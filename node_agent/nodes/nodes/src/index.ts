// nodes: project files in history, and the processes started from them.
//
// This node does not inherit the shell: it has no host filesystem abilities, no raw `exec`, no
// publishing capability and no shell sessions. `read` / `write` / `edit` / `list` / `glob` / `grep` and
// the page's `files-*` all go through `VirtualFiles` (one history unit per file). `run-node` asks
// the runtime to materialise one project into a throwaway directory and start its SDK node package
// in a permission sandbox: filesystem access is limited to that directory, and child processes,
// workers, addons and FFI are denied. `list-nodes` / `kill-node` are the only process controls,
// reading the run registry in history.
//
// The SDK host makes one node per invocation. Nothing is kept on the instance or in a process-level
// map: a started process is detached by the runtime, and its session, project and timeout live in
// the `state/runs` history unit. Every capability reads that unit when it needs to list or stop a run.
import { readFileSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RuntimeClient } from '@node-agent/runtime';
import {
  Node,
  loadResource,
  pageLanguage,
  resourceTexts,
  type NodeContext,
  type NodeHandlers,
  type Resource,
  type ToolArgs,
} from '@node-agent/sdk';
import {
  nodesPanel,
  type FileEntryView,
  type FilePreviewView,
  type NodesNotice,
  type NodesTab,
  type ProjectView,
} from './ui.js';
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
  'restore',
  'kill-node',
  'read-dev-doc',
  PANEL,
] as const;

/** The page's words in both languages: `src/i18n/*.json`, copied beside the build by copy-assets, the
 *  folder `node.i18n` names. The page is written in English, so English is also its first paint. */
const RESOURCE: Resource = loadResource(new URL('./i18n/', import.meta.url));
const RESOURCE_TEXTS = resourceTexts(RESOURCE);
// The guide is shared by every package in this checkout, not copied into one node's package. In the
// workspace and in the cloud image it is four levels up; @node-agent/local carries a copy under
// dist/docs so an installed package can answer without a checkout.
const DOC_ROOTS = [
  new URL('../../../../docs/node_dev/', import.meta.url),
  new URL('../../../docs/node_dev/', import.meta.url),
];

/** The guide in the reader's language; English is the fallback. */
function devDoc(language: string): string {
  const name = language === 'zh-CN' ? 'zh.md' : 'en.md';
  for (const root of DOC_ROOTS) {
    try {
      return readFileSync(new URL(name, root), 'utf8');
    } catch {
      // Try the copy inside the packaged dist/.
    }
  }
  throw new Error(`developer guide not found: docs/node_dev/${name}`);
}

/** The capability schemas from this package's manifest, read once so the detailed prompt can list
 *  every interface with the same argument names (and optionality) the bus validates. */
type CapabilitySchema = { properties?: Record<string, unknown>; required?: unknown };
const CAPABILITY_SCHEMAS: Record<string, CapabilitySchema> = (() => {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { node?: { caps?: Record<string, CapabilitySchema> } };
    return manifest.node?.caps ?? {};
  } catch {
    return {};
  }
})();

const DEFAULT_YIELD_MS = 10_000;
const MAX_YIELD_MS = 30_000;
const MAX_OUTPUT = 4_000;
const MAX_BUFFER = 1_000_000;
const RUNS_UNIT = 'state/runs';
/** How long connect waits for a freshly started child to register before reporting the miss. */
const RUNTIME_CONNECT_WAIT_MS = 3_000;
const RUNTIME_CONNECT_RETRY_MS = 100;
/** How often a running project's runtime-written exit file is checked. */
const PROCESS_POLL_MS = 25;
/** What a started process is, in one clause: it joins the bus with the shared credential. */
const IDENTITY = 'as a shared node';

type RunStatus = 'running' | 'exited' | 'failed' | 'killed' | 'timeout';

/** One process this node started, as stored in the `state/runs` history unit. */
type RunRecord = {
  session: string;
  name: string;
  path: string;
  args: string[];
  root: string;
  startedAt: number;
  timeoutAt: number | null;
  status: RunStatus;
  exitCode: number | null;
  signal: string | null;
};

const RUN_STATUSES: readonly RunStatus[] = ['running', 'exited', 'failed', 'killed', 'timeout'];

/** The project a run belongs to: the first path segment. */
function projectOf(path: string): string {
  return path.split('/')[0] ?? '';
}

type ExitOutcome = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stopped: boolean;
};

/** The runtime writes the child's exit outcome beside its log; it owns the process, so this is the
 *  only status nodes needs to read. */
function readExitOutcome(root: string): ExitOutcome | null {
  if (root === '') return null;
  try {
    const raw = readFileSync(join(root, '.exit.json'), 'utf8');
    if (raw.trim() === '') return null;
    const value = JSON.parse(raw) as { exitCode?: unknown; signal?: unknown; stopped?: unknown };
    return {
      exitCode: typeof value.exitCode === 'number' ? value.exitCode : null,
      signal: typeof value.signal === 'string' ? (value.signal as NodeJS.Signals) : null,
      stopped: value.stopped === true,
    };
  } catch {
    return null;
  }
}

function finishedStatus(outcome: ExitOutcome): RunStatus {
  return outcome.stopped || outcome.signal !== null
    ? 'killed'
    : outcome.exitCode === 0
      ? 'exited'
      : 'failed';
}

function removeRoot(root: string): void {
  if (root === '') return;
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // a temp directory already gone is fine
  }
}

function parseRun(value: unknown): RunRecord | null {
  if (value === null || typeof value !== 'object') return null;
  const object = value as Record<string, unknown>;
  const session = typeof object.session === 'string' ? object.session : '';
  const name = typeof object.name === 'string' ? object.name : '';
  const path = typeof object.path === 'string' ? object.path : '';
  const startedAt = typeof object.startedAt === 'number' ? object.startedAt : 0;
  if (session === '' || name === '' || path === '' || startedAt <= 0) return null;
  const status = RUN_STATUSES.includes(object.status as RunStatus)
    ? (object.status as RunStatus)
    : 'running';
  return {
    session,
    name,
    path,
    args: Array.isArray(object.args) ? object.args.map((arg) => String(arg)) : [],
    root: typeof object.root === 'string' ? object.root : '',
    startedAt,
    timeoutAt: typeof object.timeoutAt === 'number' ? object.timeoutAt : null,
    status,
    exitCode: typeof object.exitCode === 'number' ? object.exitCode : null,
    signal: typeof object.signal === 'string' ? object.signal : null,
  };
}

function runsOf(value: unknown): RunRecord[] {
  if (value === null || typeof value !== 'object') return [];
  const raw = (value as Record<string, unknown>).runs;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const run = parseRun(entry);
    return run === null ? [] : [run];
  });
}

function nextSession(runs: RunRecord[]): string {
  let next = 1;
  for (const run of runs) {
    const match = /^n(\d+)$/.exec(run.session);
    if (match !== null) next = Math.max(next, Number(match[1]) + 1);
  }
  return `n${next}`;
}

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

function tabOf(value: string): NodesTab {
  return value === 'nodes' || value === 'files' || value === 'doc' || value === 'home'
    ? value
    : 'home';
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Every interface the node offers, in the reader's language: `nodes.read({path: Path, …}) — Read
 *  file`. Required arguments have no `?`; names of capabilities and arguments come from the same
 *  i18n resource the manifest uses. */
function capabilityPrompt(nodeId: string, t: Translate): string {
  return CAPABILITIES.map((cap) => {
    const schema = CAPABILITY_SCHEMAS[cap] ?? {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((arg): arg is string => typeof arg === 'string')
        : [],
    );
    const properties =
      schema.properties !== null && typeof schema.properties === 'object'
        ? Object.keys(schema.properties)
        : [];
    const args = properties
      .map((arg) => {
        const labelKey = `label.args.${cap}.${arg}`;
        const label = t(labelKey);
        return `${arg}${required.has(arg) ? '' : '?'}: ${label === labelKey ? arg : label}`;
      })
      .join(', ');
    const titleKey = `label.caps.${cap}`;
    const title = t(titleKey);
    return `- ${nodeId}.${cap}({${args}}) — ${title === titleKey ? cap : title}`;
  }).join('\n');
}

/** The whole prompt handed to the agent when the reader creates a node: what `nodes` is, the
 *  environment it runs in, every capability it offers, and finally what the reader asked for. */
function agentPrompt(nodeId: string, want: string, t: Translate): string {
  return [
    t('home.agentPrompt.intro', { node: nodeId }),
    `## ${t('home.agentPrompt.whatTitle', { node: nodeId })}`,
    t('home.agentPrompt.what', { node: nodeId }),
    `## ${t('home.agentPrompt.envTitle')}`,
    t('home.agentPrompt.env', { node: nodeId }),
    `## ${t('home.agentPrompt.capsTitle', { node: nodeId })}`,
    capabilityPrompt(nodeId, t),
    t('home.agentPrompt.capsNote', { node: nodeId }),
    t('home.agentPrompt.request', { want }),
  ].join('\n\n');
}

/** One invocation's view of the node: project files plus a history-backed run registry. Every
 *  capability is a stateless service over that registry, so no process-level map survives between
 *  calls. */
class NodesRunner {
  readonly files: VirtualFiles;

  constructor(ctx: NodeContext) {
    this.files = new VirtualFiles(async (cap, args) => await ctx.call('history', cap, args));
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
        if (!path.includes('/')) await this.forgetProjectRuns(path);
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
        return this.listRuns(ctx.tenantId);
      case 'restore':
        return this.restore(ctx.tenantId);
      case 'kill-node':
        return this.killNode(ctx.tenantId, args);
      case 'read-dev-doc':
        return devDoc(pageLanguage(args));
      case PANEL:
        return this.panel(ctx, args);
      default:
        throw new Error(
          `${NODE_ID} only provides project files / read-dev-doc / run-node / kill-node / ui (got "${cap}")`,
        );
    }
  }

  /** The page as a DivKit card. Actions come back through this same capability: the home compose
   *  box hands a sentence to the agent, the projects view starts/stops them, and the files view
   *  browses and saves one history file. */
  private async panel(ctx: NodeContext, args: ToolArgs): Promise<unknown> {
    const language = pageLanguage(args);
    const t: Translate = (key, params) => RESOURCE_TEXTS[key]?.get(language, params) ?? key;
    const action = text(args.action);
    let tab: NodesTab = tabOf(text(args.tab));
    let notice: NodesNotice = null;
    let want = text(args.want) || text(args.prompt);
    let dir = pathParts(text(args.dir) || text(args.path) || '.', true).join('/') || '.';
    const rawFile = text(args.file);
    let filePath = rawFile === '' ? '' : pathParts(rawFile).join('/');
    let expectedRevision: number | undefined;
    let draft: string | undefined;
    let conflict = false;
    let projects: ProjectView[] = [];
    let entries: FileEntryView[] = [];

    if (action === 'create' || action === 'send' || action === 'submit') {
      tab = 'home';
      const description = want.trim();
      if (description === '') {
        notice = { kind: 'bad', text: t('home.empty') };
      } else {
        const message = agentPrompt(ctx.nodeId, description, t);
        try {
          await ctx.call('agent', 'chat_no_wait', {
            msg: { role: 'user', content: message },
          });
          notice = { kind: 'ok', text: t('home.sent', { want: description }) };
          want = '';
        } catch (error) {
          notice = { kind: 'bad', text: t('home.failed', { error: reasonOf(error) }) };
        }
      }
    } else if (action === 'prefill') {
      tab = 'home';
    } else if (action === 'start') {
      tab = 'nodes';
      const path = text(args.path);
      const name = text(args.name) || path.split('/')[0] || '';
      if (path === '') {
        notice = { kind: 'bad', text: t('projects.startFailed', { error: 'no entry file' }) };
      } else {
        try {
          await this.runNode(ctx.tenantId, { path, name, yield_ms: 200 });
          notice = { kind: 'ok', text: t('projects.started', { name }) };
        } catch (error) {
          notice = { kind: 'bad', text: t('projects.startFailed', { error: reasonOf(error) }) };
        }
      }
    } else if (action === 'stop') {
      tab = 'nodes';
      const name = text(args.name);
      try {
        const said = await this.killNode(ctx.tenantId, { name });
        notice = { kind: 'ok', text: said === '' ? t('projects.stopped', { name }) : said };
      } catch (error) {
        notice = { kind: 'bad', text: t('projects.stopFailed', { error: reasonOf(error) }) };
      }
    } else if (action === 'open-dir') {
      tab = 'files';
      filePath = '';
    } else if (action === 'open-file' || action === 'reload-file') {
      tab = 'files';
    } else if (action === 'save-file' || action === 'force-save') {
      tab = 'files';
      const content = text(args.content);
      const rawRevision = args.expectedRevision;
      if (typeof rawRevision === 'number' && Number.isSafeInteger(rawRevision))
        expectedRevision = rawRevision;
      else if (typeof rawRevision === 'string' && /^\d+$/.test(rawRevision.trim()))
        expectedRevision = Number(rawRevision.trim());
      const saveArgs: ToolArgs = { path: filePath, content };
      if (action === 'save-file' && expectedRevision !== undefined)
        saveArgs.expectedRevision = expectedRevision;
      try {
        const raw = await this.files.saveFromPage(saveArgs);
        const result = JSON.parse(raw) as { ok?: unknown; revision?: unknown };
        if (result.ok === true) {
          notice = {
            kind: 'ok',
            text: t('files.saved', { path: filePath, revision: Number(result.revision) || 0 }),
          };
          expectedRevision = undefined;
        } else {
          conflict = true;
          draft = content;
          notice = { kind: 'bad', text: t('files.conflict') };
        }
      } catch (error) {
        draft = content;
        notice = { kind: 'bad', text: t('files.saveFailed', { error: reasonOf(error) }) };
      }
    }

    let file: FilePreviewView | null = null;
    let doc = '';
    if (tab === 'nodes') {
      try {
        const raw = JSON.parse(await this.listRuns(ctx.tenantId)) as unknown;
        if (Array.isArray(raw)) {
          projects = raw.flatMap((row) => {
            if (row === null || typeof row !== 'object') return [];
            const one = row as Record<string, unknown>;
            const name = typeof one.node_name === 'string' ? one.node_name : '';
            if (name === '') return [];
            return [
              {
                name,
                status: typeof one.status === 'string' ? one.status : 'stopped',
                entry: typeof one.entry === 'string' ? one.entry : null,
              },
            ];
          });
        }
      } catch (error) {
        notice ??= { kind: 'bad', text: t('projects.loadFailed', { error: reasonOf(error) }) };
      }
    } else if (tab === 'files') {
      try {
        const raw = JSON.parse(await this.files.tree({ path: dir, depth: 1 })) as {
          path?: unknown;
          entries?: unknown;
        };
        if (typeof raw.path === 'string' && raw.path !== '') dir = raw.path;
        if (Array.isArray(raw.entries)) {
          entries = raw.entries.flatMap((entry) => {
            if (entry === null || typeof entry !== 'object') return [];
            const one = entry as Record<string, unknown>;
            const name = typeof one.name === 'string' ? one.name : '';
            const path = typeof one.path === 'string' ? one.path : '';
            const type = one.type === 'dir' ? 'dir' : 'file';
            if (name === '' || path === '') return [];
            return [{ name, path, type, size: Number(one.size) || 0 }];
          });
        }
      } catch (error) {
        notice ??= { kind: 'bad', text: t('files.loadFailed', { error: reasonOf(error) }) };
      }
      if (filePath !== '') {
        try {
          const raw = JSON.parse(await this.files.preview({ path: filePath })) as Record<
            string,
            unknown
          >;
          const editable = raw.ok === true && raw.kind === 'text';
          const revision = Number(raw.revision) || 0;
          file = {
            path: filePath,
            mime: typeof raw.mime === 'string' ? raw.mime : '',
            size: Number(raw.size) || 0,
            revision: conflict && expectedRevision !== undefined ? expectedRevision : revision,
            text: draft ?? (editable && typeof raw.text === 'string' ? raw.text : ''),
            editable,
            ...(editable
              ? {}
              : {
                  message:
                    typeof raw.message === 'string' ? raw.message : t('files.notPreviewable'),
                }),
          };
        } catch (error) {
          notice ??= { kind: 'bad', text: t('files.readFailed', { error: reasonOf(error) }) };
          filePath = '';
        }
      }
    } else if (tab === 'doc') {
      try {
        doc = devDoc(language);
      } catch (error) {
        notice = { kind: 'bad', text: t('doc.loadFailed', { error: reasonOf(error) }) };
      }
    }

    return nodesPanel({
      tab,
      language,
      texts: RESOURCE_TEXTS,
      notice,
      want,
      projects,
      dir,
      entries,
      file,
      conflict,
      doc,
    });
  }

  /** Read the run registry unit. The whole table is one history unit, updated with its revision so
   *  two stateless invocations cannot silently overwrite one another. */
  private async readRuns(): Promise<{ revision: number; runs: RunRecord[] }> {
    const stored = await this.files.readState<unknown>(RUNS_UNIT);
    if (stored === null) return { revision: 0, runs: [] };
    return { revision: stored.revision, runs: runsOf(stored.value) };
  }

  /** Replace/update the run registry atomically, retrying a revision conflict. */
  private async updateRuns(mutator: (runs: RunRecord[]) => RunRecord[]): Promise<RunRecord[]> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const state = await this.readRuns();
      const before = JSON.stringify(state.runs);
      const next = mutator(state.runs.map((run) => ({ ...run, args: [...run.args] })));
      if (JSON.stringify(next) === before) return state.runs;
      try {
        await this.files.saveState(RUNS_UNIT, { runs: next }, state.revision);
        return next;
      } catch (error) {
        if (!/conflict|changed concurrently/i.test(reasonOf(error)) || attempt === 7) throw error;
        await sleep(20 * (attempt + 1));
      }
    }
    throw new Error('could not save the run registry');
  }

  /** Reconcile persisted runs with the runtime: expired runs are stopped through the runtime, and
   *  a runtime-written exit outcome becomes a terminal record. */
  private async reconcileRuns(tenant: string): Promise<RunRecord[]> {
    const state = await this.readRuns();
    const outcomes = new Map<string, ExitOutcome>();
    const expired: RunRecord[] = [];
    for (const run of state.runs) {
      if (run.status !== 'running') continue;
      const outcome = readExitOutcome(run.root);
      if (outcome !== null) {
        // A runtime-initiated stop is what a stack restart looks like; keep the run desired and
        // let restoreRuns start it again if the runtime no longer has it. A timeout that elapsed
        // while the stack was down still wins over that restore.
        if (!outcome.stopped) outcomes.set(run.session, outcome);
        else if (run.timeoutAt !== null && Date.now() >= run.timeoutAt) expired.push(run);
        continue;
      }
      if (run.timeoutAt !== null && Date.now() >= run.timeoutAt) expired.push(run);
    }
    if (outcomes.size === 0 && expired.length === 0) return state.runs;
    const client = this.runtimeClient();
    for (const run of expired) {
      if (client === null) continue;
      try {
        await client.stopNode(run.name, tenant);
      } catch {
        // The runtime may already be gone; the timeout record still stands.
      }
    }
    const expiredSessions = new Set(expired.map((run) => run.session));
    return await this.updateRuns((runs) => {
      let changed = false;
      const next = runs.map((run) => {
        if (run.status !== 'running') return run;
        if (expiredSessions.has(run.session)) {
          removeRoot(run.root);
          changed = true;
          return { ...run, status: 'timeout' as const, exitCode: null, signal: null, root: '' };
        }
        const outcome = outcomes.get(run.session);
        if (outcome === undefined) return run;
        removeRoot(run.root);
        changed = true;
        return {
          ...run,
          status: finishedStatus(outcome),
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          root: '',
        };
      });
      return changed ? next : runs;
    });
  }

  private runtimeClient(): RuntimeClient | null {
    const url = (process.env.NODE_AGENT_RUNTIME_URL ?? '').trim();
    if (url === '') return null;
    const token = (process.env.NODE_AGENT_RUNTIME_SERVICE_TOKEN ?? '').trim();
    return new RuntimeClient({
      url,
      token,
      // Bound each attempt so a stuck socket cannot outlive the short retry window.
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(2_000) }),
    });
  }

  /** Tell the runtime to put `tenant`'s table entry on the freshly started child. The child
   *  registers as a shared node with the bus credential from `run-node`; the bus only makes it
   *  reachable from a user space after the runtime's control connection connects it. The runtime
   *  may not have seen the registration yet, so retry briefly while the child stays alive. */
  private async connectToRuntime(
    tenant: string,
    name: string,
    stopped: () => boolean,
  ): Promise<string | null> {
    const client = this.runtimeClient();
    if (client === null) return null;
    const deadline = Date.now() + RUNTIME_CONNECT_WAIT_MS;
    let last = 'runtime did not answer';
    while (Date.now() < deadline) {
      if (stopped()) return null;
      try {
        await client.connect(tenant, `private.${name}`);
        return null;
      } catch (error) {
        last = reasonOf(error);
        await sleep(RUNTIME_CONNECT_RETRY_MS);
      }
    }
    return last;
  }

  /** Remove the user table entry when a run is killed. The bus drops the connection when the
   *  child leaves, but the runtime still owns its own user bookkeeping (and in the cloud runtime
   *  the service token's table), so ask it explicitly. */
  private async disconnectFromRuntime(tenant: string, name: string): Promise<string | null> {
    const client = this.runtimeClient();
    if (client === null) return null;
    try {
      await client.disconnect(tenant, `private.${name}`);
      return null;
    } catch (error) {
      return reasonOf(error);
    }
  }

  /** Ask the runtime to materialise the project and start its SDK node package. No build step:
   *  run-node runs what history holds. The runtime owns the sandboxed child process and injects
   *  the bus credential; this node keeps the session line and the run registry in history. */
  private async runNode(tenant: string, args: ToolArgs): Promise<string> {
    const path = pathParts(text(args.path)).join('/');
    const parts = pathParts(path);
    if (parts.length < 2)
      throw new Error('run-node path wants a file inside a project, e.g. hello/src/index.ts');
    const project = parts[0] ?? '';
    const entryRel = parts.slice(1).join('/');
    if (extname(entryRel).toLowerCase() === '.py')
      throw new Error(
        'run-node sandbox only supports Node entries (.js, .mjs, .ts); Python projects cannot be sandboxed',
      );
    if (!/\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(entryRel))
      throw new Error('run-node sandbox only supports Node entries (.js, .mjs, .ts): ' + entryRel);
    const name = text(args.name).trim() || project;
    const extra = Array.isArray(args.args) ? args.args.map((arg) => String(arg)) : [];
    const yieldMs = Math.min(count(args.yield_ms) ?? DEFAULT_YIELD_MS, MAX_YIELD_MS);
    const maxOutput = count(args.max_output) ?? MAX_OUTPUT;
    const timeoutMs = count(args.timeout_ms) ?? 0;
    const client = this.runtimeClient();
    if (client === null) throw new Error('run-node needs the runtime (NODE_AGENT_RUNTIME_URL)');
    await this.reconcileRuns(tenant);

    const url = `nodes://${encodeURIComponent(tenant)}/${encodeURIComponent(project)}`;
    const handle = await client.launchNode(name, { dir: url, name, args: extra });
    const root = handle.dir;
    if (root === '') throw new Error(`run-node: runtime did not report a directory for ${name}`);
    const startedAt = Date.now();
    const timeoutAt = timeoutMs > 0 ? startedAt + timeoutMs : null;
    const record: RunRecord = {
      session: '',
      name,
      path,
      args: extra,
      root,
      startedAt,
      timeoutAt,
      status: 'running',
      exitCode: null,
      signal: null,
    };

    // Watch the runtime's exit file before the first await: a one-line script can exit while the
    // registry is being saved.
    let closed = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let resolveClosed: () => void = () => {};
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    let watching = true;
    const watch = async (): Promise<void> => {
      while (watching && !closed) {
        const outcome = readExitOutcome(root);
        if (outcome !== null) {
          closed = true;
          exitCode = outcome.exitCode;
          signal = outcome.signal;
          resolveClosed();
          return;
        }
        await sleep(PROCESS_POLL_MS);
      }
    };
    void watch();

    try {
      // Allocate the session inside the atomic update: two concurrent run-node calls must not both
      // claim n1 just because they read the registry before either wrote it.
      await this.updateRuns((runs) => {
        record.session = nextSession(runs);
        return [...runs, { ...record }];
      });
    } catch (error) {
      watching = false;
      removeRoot(root);
      throw error;
    }

    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | null = null;
    const timeoutHit = new Promise<'timeout'>((resolve) => {
      if (timeoutMs <= 0) return;
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        resolve('timeout');
      }, timeoutMs);
    });
    // The child may need a moment to register on the bus before the runtime can connect the
    // caller's table to it. Start that hand-off alongside the normal yield wait; once the child
    // has joined this resolves without delaying the answer.
    const connectPromise = this.connectToRuntime(tenant, name, () => closed || timedOut);
    await Promise.race([
      closedPromise.then(() => 'closed' as const),
      sleep(yieldMs).then(() => 'yield' as const),
      timeoutHit,
    ]);
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);

    if (!closed && (timedOut || (timeoutAt !== null && Date.now() >= timeoutAt))) {
      timedOut = true;
      try {
        await client.stopNode(name, tenant);
      } catch {
        // The runtime owns the process; it may already have stopped it.
      }
      await Promise.race([closedPromise, sleep(150)]);
    }

    const runtimeWarning = await connectPromise;
    const output = this.readOutput(record, maxOutput);
    watching = false;
    if (!closed && timedOut) {
      const timedOutRecord: RunRecord = { ...record, status: 'timeout', root: '' };
      removeRoot(record.root);
      await this.replaceRun(timedOutRecord);
      return this.exitLine(timedOutRecord, output);
    }
    if (!closed) {
      const notice = runtimeWarning === null ? '' : `\nruntime connect: ${runtimeWarning}`;
      return `running: session ${record.session} (${nowSeconds(record.startedAt)}, ${IDENTITY})\n${output}${notice}`;
    }

    const status: RunStatus =
      timedOut || (timeoutAt !== null && Date.now() >= timeoutAt)
        ? 'timeout'
        : signal !== null
          ? 'killed'
          : exitCode === 0
            ? 'exited'
            : 'failed';
    const finalRecord: RunRecord = {
      ...record,
      status,
      exitCode,
      signal,
      root: '',
    };
    removeRoot(record.root);
    await this.replaceRun(finalRecord);
    return this.exitLine(finalRecord, output);
  }

  private async replaceRun(next: RunRecord): Promise<void> {
    try {
      await this.updateRuns((runs) =>
        runs.map((run) => (run.session === next.session ? next : run)),
      );
    } catch {
      // The process outcome is already known; a history hiccup must not turn it into a failed call.
    }
  }

  private readOutput(run: RunRecord, max: number): string {
    let all = '';
    if (run.root !== '') {
      try {
        all = readFileSync(join(run.root, 'output.log'), 'utf8');
      } catch {
        all = '';
      }
    }
    if (all.length > MAX_BUFFER) all = all.slice(-MAX_BUFFER);
    return all.length > max ? `${all.slice(0, max)}\n… (${all.length - max} more characters)` : all;
  }

  private exitLine(run: RunRecord, output: string): string {
    const status =
      run.status === 'timeout'
        ? `exit 124 (killed on timeout, ${IDENTITY})`
        : run.status === 'killed' || run.signal !== null
          ? `exit ${run.exitCode ?? '?'} (killed by ${run.signal ?? 'SIGTERM'}, ${IDENTITY})`
          : `exit ${run.exitCode ?? '?'} (${IDENTITY})`;
    const body = output.trimEnd();
    return body === '' ? status : `${status}\n${body}`;
  }

  /** Running project nodes are runtime-owned; after a stack restart they must be started again
   *  when this node is read. If a persisted run still says running but the runtime no longer has
   *  that node, launch it through the same `nodes://` path. */
  private async restoreRuns(tenant: string, runs: RunRecord[]): Promise<RunRecord[]> {
    const client = this.runtimeClient();
    if (client === null) return runs;
    let sessions: Record<string, unknown>;
    try {
      sessions = await client.sessions();
    } catch {
      return runs;
    }
    const running = new Set<string>();
    const users = Array.isArray(sessions.users) ? sessions.users : [];
    for (const entry of users) {
      if (entry === null || typeof entry !== 'object') continue;
      const nodes = (entry as { nodes?: unknown }).nodes;
      if (!Array.isArray(nodes)) continue;
      for (const node of nodes) {
        if (node === null || typeof node !== 'object') continue;
        const view = node as { name?: unknown; running?: unknown };
        if (view.running === true && typeof view.name === 'string') running.add(view.name);
      }
    }
    const latest = new Map<string, RunRecord>();
    for (const run of runs) {
      const previous = latest.get(run.name);
      if (previous === undefined || run.startedAt > previous.startedAt) latest.set(run.name, run);
    }
    const stale = [...latest.values()].filter(
      (run) => run.status === 'running' && !running.has(run.name),
    );
    if (stale.length === 0) return runs;

    const changed = new Map<string, RunRecord>();
    for (const run of stale) {
      const project = projectOf(run.path);
      const entry = await this.files.entry(project);
      if (entry === null) {
        removeRoot(run.root);
        changed.set(run.session, { ...run, status: 'failed', root: '' });
        continue;
      }
      if (run.timeoutAt !== null && Date.now() >= run.timeoutAt) {
        removeRoot(run.root);
        changed.set(run.session, { ...run, status: 'timeout', root: '' });
        continue;
      }
      try {
        const url = `nodes://${encodeURIComponent(tenant)}/${encodeURIComponent(project)}`;
        const handle = await client.launchNode(run.name, {
          dir: url,
          name: run.name,
          args: run.args,
        });
        if (handle.dir === '') throw new Error('runtime did not report a directory');
        removeRoot(run.root);
        const next: RunRecord = {
          ...run,
          path: entry,
          root: handle.dir,
          startedAt: Date.now(),
          status: 'running',
          exitCode: null,
          signal: null,
        };
        changed.set(run.session, next);
        void this.connectToRuntime(tenant, run.name, () => readExitOutcome(handle.dir) !== null);
      } catch {
        removeRoot(run.root);
        changed.set(run.session, { ...run, status: 'failed', root: '' });
      }
    }
    return await this.updateRuns((current) =>
      current.map((run) => changed.get(run.session) ?? run),
    );
  }

  /** The runtime calls this once, after all of a reader's nodes are on the bus. It reconciles the
   *  persisted run registry and relaunches every project that was running before the restart;
   *  the page itself must not be the trigger, because a reader who never opens it still expects
   *  their project nodes to come back. */
  private async restore(tenant: string): Promise<string> {
    const runs = await this.reconcileRuns(tenant);
    const next = await this.restoreRuns(tenant, runs);
    const running = next.filter((run) => run.status === 'running').length;
    return `restored ${running} running project node${running === 1 ? '' : 's'}`;
  }

  private async listRuns(tenant: string): Promise<string> {
    // Every project in history is a node under development, even before it has been started; a
    // persisted process record for the same name overrides its status.
    const projects = await this.files.projects();
    const present = new Set(projects);
    let runs = await this.reconcileRuns(tenant);
    if (runs.some((run) => run.status !== 'running' && !present.has(projectOf(run.path)))) {
      runs = await this.updateRuns((current) =>
        current.filter((run) => run.status === 'running' || present.has(projectOf(run.path))),
      );
    }
    const latest = new Map<string, RunRecord>();
    for (const run of runs) {
      const previous = latest.get(run.name);
      if (previous === undefined || run.startedAt > previous.startedAt) latest.set(run.name, run);
    }
    const names = new Set<string>(projects);
    for (const run of latest.values()) {
      // A finished process whose project was deleted is not a project any more. A running one
      // still is: show it until it is stopped.
      if (run.status === 'running' || present.has(projectOf(run.path))) names.add(run.name);
    }
    const rows = await Promise.all(
      [...names].map(async (node_name) => {
        const run = latest.get(node_name);
        const entry = run?.path ?? (await this.files.entry(node_name));
        return {
          node_name,
          status: run === undefined ? 'stopped' : run.status,
          entry,
        };
      }),
    );
    rows.sort(
      (a, b) =>
        Number(b.status === 'running') - Number(a.status === 'running') ||
        a.node_name.localeCompare(b.node_name),
    );
    return JSON.stringify(rows);
  }

  private async killNode(tenant: string, args: ToolArgs): Promise<string> {
    const name = text(args.name).trim();
    const session = text(args.session_id).trim();
    if (name === '' && session === '')
      throw new Error('kill-node wants name=<run-node name> or session_id=<session>');
    const runs = await this.reconcileRuns(tenant);
    const matches = runs.filter((run) =>
      session !== '' ? run.session === session : run.name === name,
    );
    if (matches.length === 0)
      throw new Error(`no node started by run-node matches ${session || name}`);
    const running = matches.filter((candidate) => candidate.status === 'running');
    const run = running.at(-1) ?? matches.at(-1);
    if (run === undefined) throw new Error('no matching run-node process');
    if (run.status !== 'running') {
      const warning = await this.disconnectFromRuntime(tenant, run.name);
      const notice = warning === null ? '' : `\nruntime disconnect: ${warning}`;
      return `node ${run.name} (session ${run.session}) has already finished${notice}`;
    }
    const signalName = (text(args.signal) || 'SIGTERM') as NodeJS.Signals;
    const client = this.runtimeClient();
    if (client === null) throw new Error('kill-node needs the runtime (NODE_AGENT_RUNTIME_URL)');
    try {
      await client.stopNode(run.name, tenant);
    } catch (error) {
      throw new Error(`kill-node: runtime could not stop ${run.name}: ${reasonOf(error)}`);
    }
    const outcome = await this.waitForExit(run.root, 2_500);
    if (outcome === null) throw new Error(`node ${run.name} is still running`);
    removeRoot(run.root);
    const killed: RunRecord = {
      ...run,
      status: 'killed',
      signal: signalName,
      exitCode: outcome.exitCode,
      root: '',
    };
    await this.replaceRun(killed);
    const warning = await this.disconnectFromRuntime(tenant, run.name);
    const notice = warning === null ? '' : `\nruntime disconnect: ${warning}`;
    return `killed node ${run.name} (session ${run.session})${notice}`;
  }

  private async waitForExit(root: string, ms: number): Promise<ExitOutcome | null> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const outcome = readExitOutcome(root);
      if (outcome !== null) return outcome;
      await sleep(PROCESS_POLL_MS);
    }
    return readExitOutcome(root);
  }

  /** Drop finished process records for a project that was deleted. */
  private async forgetProjectRuns(project: string): Promise<void> {
    try {
      await this.updateRuns((runs) =>
        runs.filter(
          (run) =>
            projectOf(run.path) !== project ||
            (run.status === 'running' && readExitOutcome(run.root) === null),
        ),
      );
    } catch {
      // The project deletion succeeded; a history hiccup in the badge table is not fatal.
    }
  }
}

/** nodes: project files in history, and the node processes started from them. */
export class NodesNode extends Node {
  readonly handlers: NodeHandlers;

  private readonly runner: NodesRunner;

  constructor(ctx: NodeContext) {
    super(ctx);
    // Each invocation gets its own runner; there is no process-level service or map to keep alive.
    this.runner = new NodesRunner(ctx);

    // The same cap names the manifest in package.json carries; the host dispatches by name and
    // refuses any it does not know, so this map and that block have to agree on every entry.
    this.handlers = Object.fromEntries(
      CAPABILITIES.map((cap) => [cap, (args: ToolArgs) => this.runner.handle(cap, ctx, args)]),
    );
  }

  /** The node's entry for one capability. The host goes through `handlers`, which is this method;
   *  it stays public so a test can drive one capability without a bus. */
  async handle(cap: string, args: ToolArgs = {}): Promise<unknown> {
    return await this.runner.handle(cap, this.ctx, args);
  }

  /** The history-backed filesystem of the invocation being served. */
  get files(): VirtualFiles {
    return this.runner.files;
  }
}

export default NodesNode;
