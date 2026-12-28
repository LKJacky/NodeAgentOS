// One agent: its transcript, queue, turns and stop. A family of agents is one runtime each, held
// together by `AgentFamily`; this object never knows a sibling.
//
// The SDK builds one Node per invocation, so nothing here may live in the Node: this runtime is one
// per agent, made on the first call and shared by every invocation that follows. It owns the one
// model, the one queue and the one turn, which is what makes `stop` from one call stop the turn
// another call opened.
//
// One turn is one round at a time: take the highest-priority message waiting, run the model, run the
// tools it asked for, and go round again until the model answers in prose and nothing is left in the
// `interpret` lane. `chat` is "queue a message with a promise and await it"; `priority` is the
// queue's order: `interpret` (in at the end of the round that is running) or `queue` (the default).
import type { BindingScope } from '@node-agent/sdk';
import type { JsonObject } from '@node-agent/provider/core';
import { Cache } from './cache.js';
import {
  activeProviderStorage,
  settingsStorage,
  storageAvailable,
  subagentsStorage,
  type StoredAgent,
} from './storage.js';
import { agentLog } from './log.js';
import { agentNameOf } from './names.js';
import { AgentBusEnv, CANCELLED } from './env.js';
import { DirectProvider, missingConfig, type CoreBuilder } from './direct.js';
import { providerState } from './provider.js';
import {
  emptyUsage,
  charCount,
  headOf,
  PRIORITY_RANK,
  priorityOf,
  QUEUE,
  tailOf,
  utcIn,
  utcNow,
  type Priority,
} from './helpers.js';
import {
  CachedModel,
  NodeProvider,
  ProviderNodes,
  SHARED_PROVIDER_NODE,
  STREAM_TOPIC_PREFIX,
  StatedModel,
  StreamHub,
  streamIdleMs,
  type ModelOptions,
} from './model.js';
import {
  StreamAssembly,
  type StreamDelta,
  type StreamDeltaEvent,
  type StreamEnd,
  type StreamEventOut,
  type StreamStart,
  type StreamState,
} from './stream.js';
import {
  DEFAULT_SETTINGS,
  effectiveSettings,
  envNumber,
  mergePatches,
  parseSettingsPatch,
  readStoredSettings,
  settingsUnit,
  SETTINGS_NAMES,
  RESTART_REQUIRED_SETTINGS,
  LIVE_SETTINGS,
  type AgentSettings,
  type SettingsPatch,
} from './settings.js';
import type { Message, Provider, ToolCall, ToolSpec, UsageSummary } from './types.js';

/** The default question timeout, in seconds: what `ask_user` waits when the asker names no deadline.
 *  The deployment's number, not a setting: an agent that needs another one passes `timeout_seconds`
 *  on the call itself. */
export const ASK_TIMEOUT_SECONDS = 300;

/** How many times one save is tried when the history node says someone else wrote first. */
const SETTINGS_SAVE_ATTEMPTS = 3;

/** The lines handed to the agent, with the promise its caller is waiting on. One message is a list
 *  of one; a caller may hand over a whole exchange, and every line of it is filed. */
type Round = {
  readonly messages: readonly Message[];
  readonly priority: Priority;
  readonly seq: number;
  start: number;
  resolve: (messages: Message[]) => void;
  reject: (error: Error) => void;
};

/** A question the model asked and the reader has not answered yet. */
type PendingAsk = {
  readonly id: string;
  readonly input: 'button' | 'text';
  readonly default: string | null;
  readonly deadline: string | null;
  settle: (answer: string | null) => void;
  timer?: NodeJS.Timeout;
};

/** How long a sub-agent runtime may sit idle after a turn before it is closed and dropped. */
export const DEFAULT_IDLE_DESTROY_MS = 1_000;

export type RuntimeOptions = {
  readonly historyRequired?: boolean;
  /** Whether this runtime may ask the reader at all: what an embedder passes is the floor, and the
   *  agent's own `allowAskUser` setting is laid over it. */
  readonly allowAskUser?: boolean;
  /** Whether this runtime may start sub-agents; a sub-agent itself never may, and the agent's
   *  `allowSpawn` setting can only make it narrower. */
  readonly allowSpawn?: boolean;
  readonly maxAgents?: number;
  readonly cacheSize?: number;
  /** Characters one `read_cache` page holds; the agent's own setting is laid over it. */
  readonly cachePageSize?: number;
  readonly maxInputPerTurn?: number;
  readonly compressionThreshold?: number;
  readonly compressionOverflow?: number;
  readonly compressionTokens?: number;
  /** How many model/tool rounds one turn may take; 0 leaves it unlimited. */
  readonly max_steps?: number;
  /** How many tokens one round may answer with; 0 leaves the model server's own default. */
  readonly maxCompletionTokens?: number;
  /** What the model is told when the oldest messages are cut away; the agent's own notice otherwise. */
  readonly compressionNotice?: string;
  readonly continueNotice?: string;
  /** A provider handed in by the caller (a test, or an embedder that holds its own model). */
  readonly provider?: Provider;
  /** How a `provider` row is dialled when this process does it: the provider package's core, unless
   *  an embedder (or a test) passes its own builder. `local-provider` rows never take this path. */
  readonly buildProvider?: CoreBuilder;
  /** The provider row to start from when history has none (Python's provider_name). */
  readonly providerName?: string;
  /** A tab drawing for this agent's own panel (validated `<svg>...</svg>`). */
  readonly icon?: string;
  /** How long a sub-agent runtime may sit idle after a turn before it is closed and dropped.
   *  Defaults to `DEFAULT_IDLE_DESTROY_MS`. */
  readonly idleDestroyMs?: number;
  /** Called with every line committed to the transcript, for the page. */
  readonly onCommit?: ModelOptions['onCommit'];
  /** Called with every stream event published on this agent's topic, for an embedder that draws its
   *  own page. The bus is the default: the events go to whoever subscribed. */
  readonly onStream?: (event: StreamEventOut) => void;
};

/** What `agent.status` answers: what the agent is doing, what is waiting behind it, what it spent,
 *  and where the answer it is writing has got to. */
export type AgentStatus = {
  state: 'idle' | 'generating' | 'tool' | 'stopping';
  queued: Message[];
  usage: UsageSummary;
  /** The stream a page can join: its id, the line it will become, and the last seq published. No
   *  text: the whole draft is only ever sent when a page asks for it (`stream`). */
  stream: { id: string; messageId: string; seq: number } | null;
};

/** One row of the page's agent switch: who is there to look at, and what each one is doing. */
export type AgentRow = {
  /** What an `agent` argument names it with. */
  name: string;
  /** The topic its transcript, its stream and its questions are published on. */
  topic: string;
  /** The agent that started it, or null for the main agent. */
  parent: string | null;
  state: 'idle' | 'generating' | 'tool' | 'stopping';
  /** How many sub-agents it runs (a sub-agent always answers 0). */
  children: number;
  /** The drawing it was created with, when it was given one. */
  icon?: string;
};

/** Read either the current `{agents:[{...}]}` shape or the old `{names:[...]}` one. */
function storedAgentOf(value: unknown): StoredAgent | null {
  if (typeof value === 'string') return { name: value };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const saved = value as { name?: unknown; icon?: unknown; provider?: unknown };
  if (typeof saved.name !== 'string' || saved.name === '') return null;
  return {
    name: saved.name,
    ...(typeof saved.icon === 'string' ? { icon: saved.icon } : {}),
    ...(typeof saved.provider === 'string' ? { provider: saved.provider } : {}),
  };
}

function messageOf(value: unknown): Message {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('a chat message must be an object like { role: "user", content: "..." }');
  }
  const raw = value as Record<string, unknown>;
  const role = raw.role ?? 'user';
  if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') {
    throw new Error(`unknown message role: ${String(role)}`);
  }
  const content = raw.content;
  if (typeof content !== 'string') throw new Error('a chat message needs content as a string');
  return { role, content };
}

/** What one `chat` call hands over: one message, or a whole list of them.
 *
 *  Both come back as a list, because that is what a round carries. A caller that hands over a list
 *  has written an exchange of its own, and the lines are filed in the order it gave them, so the
 *  model reads them in that order and `history` reads them back the same way. */
function messagesOf(value: unknown): Message[] {
  if (!Array.isArray(value)) return [messageOf(value)];
  if (value.length === 0) throw new Error('chat needs at least one message');
  return value.map((one, index) => {
    try {
      return messageOf(one);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`message ${index}: ${why}`);
    }
  });
}

/** How much text one round hands the agent: what the log says it queued. */
function bytesOf(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) {
    if (typeof message.content === 'string') total += message.content.length;
  }
  return total;
}

function stamp(): string {
  // The reader's clock, as the Python twin writes it: `2026-10-29 16:29:18 UTC+08:00`.
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const text = now.toISOString().replace('T', ' ').slice(0, 19);
  return `${text} UTC+08:00`;
}

/** The caller's name and its clock, in front of the line the model reads: a message handed over by
 *  another node says who handed it over. */
export function addMetaInfo(source: string, content: string): string {
  return `FROM: ${source}, TIME: ${stamp()}\n\n${content}`;
}

/** The family a runtime belongs to: the shared hub and the operations that span agents. A
 *  runtime never reaches into a sibling; it asks the family. */
export interface RuntimeGroup {
  readonly hub: StreamHub;
  spawnAgent(name: string, icon?: string, provider?: string): Promise<string>;
  destroyAgent(name: string): Promise<string>;
  /** Close an idle runtime without deleting its transcript. */
  retireAgent(name: string): Promise<void>;
  agentsChanged(): Promise<void>;
  settingsChanged(source: AgentRuntime): Promise<void>;
}

/** What one runtime is made of. The host's `ctx.bind` owns the instance; this type says only what
 *  it needs to exist. */
export type RuntimeInit = {
  /** The family this runtime belongs to. */
  readonly group: RuntimeGroup;
  readonly options?: RuntimeOptions;
  /** The host-lifetime bus of this tenant: identity, call, publish, directory, fetch. Never an
   *  invocation's context - a background turn outlives the call that opened it. */
  readonly scope: BindingScope;
  /** The name this agent answers to in the page and in `run_on_node`'s `node`: the bus name for the
   *  main agent, its own name for a sub-agent. */
  readonly name?: string;
  /** The topic this agent publishes its transcript and its questions on. A sub-agent publishes on
   *  `<the bus name>.<its own name>`, so a page can follow one agent at a time. */
  readonly topic?: string;
  /** What every history unit of this agent starts with: `''` for the main agent, `sub.<name>.` for a
   *  sub-agent. One bus identity holds one transcript per agent, kept apart by this. */
  readonly unitPrefix?: string;
  /** The runtime that started this one, or none for the main agent. */
  readonly parent?: AgentRuntime;
};

/** What one invocation tells the object it hands work to. The object keeps none of the context
 *  itself; `from` names the caller in the line the model reads, `deadline` is theirs to watch. */
export type ChatMeta = {
  readonly from?: string;
  readonly deadline?: number;
};

/** The opaque strings derived once from the scope. A bus name is a wire fact: the identity every
 *  agent of one family shares, and the node history files a unit under. The topic is where one
 *  agent's transcript is published, which is what keeps a main agent and its sub-agents apart on
 *  one identity. History is the server's: it names its own user and tenant, and a calling node
 *  sends neither. */
type RuntimeIdentity = {
  /** The bus name the whole family answers to: one tenant, one registration. */
  readonly busName: string;
  /** Where this agent publishes: the bus name, or `<bus name>.<its own name>` for a sub-agent. */
  readonly topic: string;
};

function identityOf(scope: BindingScope, topic?: string): RuntimeIdentity {
  if (scope.nodeId === '') throw new Error('the binding scope has no identity');
  return { busName: scope.nodeId, topic: topic ?? scope.nodeId };
}

export class AgentRuntime {
  /** The tenant's bus, and the only place this object reads who it is: identity, calls, publish,
   *  directory, fetch. Never an invocation's context. */
  readonly scope: BindingScope;
  /** The opaque strings derived once from the scope; nothing here reads tenant/node ids. */
  readonly identity: RuntimeIdentity;
  /** The name one `agent` argument uses for this runtime: the bus name, or a sub-agent's own. */
  readonly name: string;
  /** The family this runtime belongs to. */
  readonly group: RuntimeGroup;
  /** The runtime that started this one, or null for the main agent. */
  readonly parent: AgentRuntime | null;
  /** What this agent's history units start with: `''`, or `sub.<name>.` for a sub-agent. */
  readonly unitPrefix: string;
  readonly options: RuntimeOptions;
  readonly cache: Cache;
  readonly providerNodes: ProviderNodes;
  /** The streams this family is waiting on. One hub for the main agent and every sub-agent: the bus
   *  delivers an event to the node, the node hands it to the main runtime, and a sub-agent that chose
   *  a provider of its own has its queue in the same place. Stream ids are unique, so sharing costs
   *  nothing and a child's stream cannot be missed. */
  readonly hub: StreamHub;
  env: AgentBusEnv | null = null;
  model: CachedModel | null = null;

  #starting: Promise<void> | null = null;
  #loading: Promise<CachedModel> | null = null;
  #queue: Round[] = [];
  #waiting: Round[] = [];
  #wake: (() => void) | null = null;
  #idleWaiters: (() => void)[] = [];
  #pumping = false;
  /** The turn pump in flight, so close() can wait for a line it is still writing. */
  #pumpDone: Promise<void> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #seq = 0;
  /** The answer this runtime is writing right now, or null between rounds. One per runtime: a
   *  sub-agent's page sees only its own topic, so two answers never meet in one assembly. */
  #live: StreamAssembly | null = null;
  #streamSeq = 0;
  #step: { controller: AbortController; tool: ToolCall | null } | null = null;
  #duringStop = false;
  #closed = false;
  /** The one close in flight, shared by every caller that arrives while it runs. */
  #closing: Promise<void> | null = null;
  #provider: Provider | null = null;
  #providerName: string | null = null;
  /** This agent's own settings, as its page last saved them: only the fields somebody chose, so a
   *  field nobody touched keeps following the deployment's default. */
  #stored: SettingsPatch = {};
  /** The revision of the settings unit this process last saw, so a save names what it replaces. */
  #settingsRevision: number | undefined;

  readonly #asks = new Map<string, PendingAsk>();
  readonly #timedOut = new Map<string, string | null>();
  readonly #earlyAnswers = new Map<string, string>();
  #askSeq = 0;

  constructor(init: RuntimeInit) {
    const { scope } = init;
    this.scope = scope;
    this.identity = identityOf(scope, init.topic);
    this.name = init.name ?? this.identity.busName;
    this.group = init.group;
    this.parent = init.parent ?? null;
    this.hub = init.group.hub;
    this.unitPrefix = init.unitPrefix ?? '';
    this.options = init.options ?? {};
    const fromEnv = Number(process.env.NODE_AGENT_CACHE_SIZE ?? '');
    this.cache = new Cache(
      this.options.cacheSize ??
        (Number.isSafeInteger(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_SETTINGS.cacheSize),
      null,
    );
    this.providerNodes = new ProviderNodes(() => this.bus());
  }

  /** The tenant's bus, viewed through the same small interface the rest of the package uses. */
  bus(): BindingScope {
    return this.scope;
  }

  get providerName(): string | null {
    return this.#providerName;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Bind the bus this runtime talks through, initialize its cache and environment, and build the
   *  model it will use. A runtime is ready to take a turn when this resolves. */
  async ready(): Promise<void> {
    if (this.#starting === null) this.#starting = this.#start();
    await this.#starting;
  }

  async #start(): Promise<void> {
    const started = Date.now();
    agentLog('info', 'agent.start', { agent: this.name, parent: this.parent?.name });
    const bus = this.bus();
    this.env = new AgentBusEnv(
      {
        busName: this.identity.busName,
        selfName: this.name,
        bus,
        cache: this.cache,
        ask: (callId, args) => this.ask(callId, args),
        spawnAgent: (name, icon, provider) => this.group.spawnAgent(name, icon, provider),
        destroyAgent: (name) => this.group.destroyAgent(name),
      },
      {
        // What the settings allow is applied again by `#applyRuntimeSettings` once they are read: a
        // stored switch is in force on the first turn and not only on the turn after a restart.
        allowAskUser: this.allowAskUser,
        allowSpawn: this.allowSpawn(),
        allowSearchCache: this.settings.allowSearchCache,
        allow_node: this.settings.allow_node,
      },
    );
    const persistent = await storageAvailable(this.bus());
    this.cache.useScope(persistent ? this.bus() : null, this.unitPrefix);
    await this.cache.restore();
    await this.#loadSettings();
    // The numbers a component reads once are handed to it here, so a stored value is in force on the
    // first turn this process runs and not only on the one after a restart.
    await this.applyRuntimeSettings();
    // The model is built with the settings and provider this runtime just loaded, so the first turn
    // finds a model already carrying them.
    await this.#ensureModel();
    // The children a previous run saved are always started again: `restoreAgents` was removed, so the
    // behaviour that used to be the setting's default is the only one left.
    agentLog('info', 'agent.ready', {
      agent: this.name,
      history: persistent,
      ms: Date.now() - started,
    });
  }

  /** Build the one model this runtime uses, with the provider and transcript it starts from. */
  async #ensureModel(): Promise<CachedModel> {
    if (this.model !== null) return this.model;
    if (this.#loading === null) {
      const loading = this.#loadModel();
      this.#loading = loading;
      void loading.catch(() => {
        if (this.#loading === loading) this.#loading = null;
      });
    }
    return await this.#loading;
  }

  async #loadModel(): Promise<CachedModel> {
    const persistent = this.cache.enabled;
    const provider = await this.#resolveProvider();
    const options: ModelOptions = {
      // The compression pair the agent runs on: read from its settings when the model is built, and
      // handed to it again after every save, so a model that already exists compresses at the new
      // number from the next round on.
      compressionThreshold: this.settings.compressionThreshold,
      compressionOverflow: this.settings.compressionOverflow,
      compressionTokens: this.settings.compressionTokens,
      // 0 is "no cap of our own": the wire carries no max_completion_tokens then, and the model
      // server's own default answers.
      maxCompletionTokens:
        this.settings.maxCompletionTokens > 0 ? this.settings.maxCompletionTokens : null,
      compressionNotice: this.settings.compressionNotice,
      continueNotice: this.settings.continueNotice,
      radicalForget: this.settings.radicalForget,
      // The compression notice quotes its two lines within the input cap, so a wider cap quotes more.
      maxInputLengthPerTurn: this.settings.maxInputLengthPerTurn,
      onCommit: this.options.onCommit ?? ((messages) => this.#announce(messages)),
      onDelta: (delta) => this.#announceDelta(delta),
    };
    let model: CachedModel = persistent
      ? new StatedModel(provider, this.bus(), this.unitPrefix, options)
      : new CachedModel(provider, options);
    if (model instanceof StatedModel) {
      try {
        await model.load();
      } catch (error) {
        if (this.options.historyRequired ?? true) throw error;
        console.warn(
          `agent: failed to load history; persistent history is disabled: ${error instanceof Error ? error.message : String(error)}`,
        );
        model = new CachedModel(provider, options);
      }
    }
    this.model = model;
    agentLog('info', 'model.loaded', {
      agent: this.name,
      provider: this.providerName,
      persistent: model instanceof StatedModel,
    });
    return model;
  }

  /** The provider this agent talks through: a row of a provider node on the bus, or the one an
   *  embedder passed in. The bus is the only production source — there is no keyless stand-in, so a
   *  bus without a provider answers with an error instead of an invented answer.
   *
   *  A sub-agent is no different from the main agent here: it was handed a row when it was created
   *  (its parent's, unless it was given one), it keeps its own copy of that choice in its own
   *  history, and a switch by the parent afterwards does not reach it. */
  async #resolveProvider(): Promise<Provider> {
    if (this.#provider !== null) return this.#provider;
    if (this.options.provider !== undefined) {
      this.#provider = this.options.provider;
      return this.#provider;
    }
    let rows: string[] = [];
    try {
      rows = await this.providerNodes.names();
    } catch {
      rows = [];
    }
    const stored = await this.#loadActiveProvider();
    const selected = this.#providerName ?? stored ?? this.options.providerName ?? null;
    const chosen = ProviderNodes.rowOf(selected, rows) ?? selected ?? rows[0] ?? null;
    this.#providerName = chosen;
    this.#provider = this.#makeProvider(chosen);
    return this.#provider;
  }

  /** Tell the page that a line was committed; a bus that cannot publish is not a failed turn. */
  #announce(messages: readonly Message[]): void {
    try {
      this.scope.publish(this.identity.topic, messages);
    } catch {
      // A listener that is gone is not a turn that failed.
    }
  }

  /** Publish one stream event, on this agent's topic and to an embedder that asked for them. A bus
   *  that cannot publish is not a failed turn: watching one is a convenience, not a deliverable. */
  #announceStream(event: StreamEventOut): void {
    const onStream = this.options.onStream;
    if (onStream !== undefined) {
      try {
        onStream(event);
      } catch {
        // An embedder that throws must not fail the turn it was watching.
      }
    }
    try {
      this.scope.publish(this.identity.topic, event);
    } catch {
      // A listener that is gone is not a turn that failed.
    }
  }

  /** The start of one round's answer: the id a delta names, the agent writing it and the line it will
   *  become when the round commits. Published lazily - on the first delta - so a round that streams
   *  no news spends no events on an empty draft. */
  #startStream(): StreamAssembly {
    this.#streamSeq += 1;
    const id = `${this.name}#${this.#streamSeq}`;
    const live = new StreamAssembly(id, this.name, `m${this.#streamSeq}`);
    this.#live = live;
    const start: StreamStart = {
      type: 'stream_start',
      id,
      agent: this.name,
      messageId: live.messageId,
      role: 'assistant',
      seq: 0,
    };
    this.#announceStream(start);
    return live;
  }

  /** One delta of the answer being written: only what just arrived, and the seq that says which one
   *  it is. This is the whole point of the protocol - the accumulated line is never republished. */
  #announceDelta(delta: StreamDelta): void {
    const live = this.#live ?? this.#startStream();
    live.apply(delta);
    live.seq += 1;
    const event: StreamDeltaEvent = {
      type: 'stream_delta',
      id: live.id,
      agent: live.agent,
      messageId: live.messageId,
      seq: live.seq,
      ...delta,
    };
    this.#announceStream(event);
  }

  /** The round is over: its line is committed (or a stop cut it short) and the draft is done. The
   *  transcript is the truth from here, so this only tells a page to drop the tail it assembled. */
  #endStream(canceled: boolean): void {
    const live = this.#live;
    this.#live = null;
    if (live === null) return;
    const end: StreamEnd = {
      type: 'stream_end',
      id: live.id,
      agent: live.agent,
      messageId: live.messageId,
      seq: live.seq + 1,
      canceled,
    };
    this.#announceStream(end);
  }

  /** What is being written right now, as it stands, or null between rounds. The one payload that
   *  carries the line so far: a page that lost a delta - a dropped frame, a reconnected stream, a
   *  gap in the seq - asks for it once instead of guessing what it missed. */
  streamState(): StreamState | null {
    return this.#live === null ? null : this.#live.state();
  }

  /** History files units under the calling node, and the whole family shares one calling node: the
   *  prefix (`''` for the main agent, `sub.<name>.` for a sub-agent) is what keeps one agent's
   *  transcript, cache and provider row apart from the others'. */
  /** Start an agent under this runtime's identity. A sub-agent is a runtime of this same class,
   *  held here: it publishes on its own topic, files its units under its own prefix, and is not a
   *  node - so nothing about its permissions is separate from its parent's.
   *
   *  `icon` is required - its tab has to be told apart from the others - and `provider` is not. Only
   *  a restore passes less: a `subagents` unit written before icons were required keeps no drawing,
   *  and the page falls back to its own. */
  /** The provider row a child would start on: the one it names, else this agent's current row,
   *  else the first row the provider node offers. */
  async providerRowFor(provider: string | undefined): Promise<string> {
    const named = typeof provider === 'string' ? provider.trim() : '';
    if (named !== '') return named;
    const own = await this.#ownProviderName();
    if (own !== null) return own;
    let rows: string[] = [];
    try {
      rows = await this.providerNodes.names();
    } catch {
      rows = [];
    }
    const chosen = rows[0] ?? '';
    if (chosen !== '') this.#providerName = chosen;
    return chosen;
  }

  /** Whether this agent may start a sub-agent at all. Two things decide it: what it was started
   *  with (a sub-agent itself never may), and its own `allowSpawn` setting - which `settings` has
   *  already kept inside that floor. */
  allowSpawn(): boolean {
    return this.settings.allowSpawn;
  }

  /** Whether this agent may ask the reader anything: its `allowAskUser` setting over what it was
   *  started with (a sub-agent may not, and its page has nobody to ask). */
  get allowAskUser(): boolean {
    return this.settings.allowAskUser;
  }

  #makeNodeProvider(name: string | null): NodeProvider {
    // The idle timeout is the deployment's, read every time a stream starts: `streamIdleMs()` is
    // NODE_AGENT_STREAM_IDLE_MS with this package's default under it, and is no longer a setting.
    return new NodeProvider(() => this.bus(), this.providerNodes, this.hub, name, streamIdleMs);
  }

  /** A `provider` row, dialled here: the provider package's own core, the row as the node holds it,
   *  and this process's `fetch`. No `chat` and no stream crosses the bus for it. */
  #makeDirectProvider(name: string): DirectProvider {
    const { node, name: row } = ProviderNodes.split(name);
    const owner = node ?? SHARED_PROVIDER_NODE;
    return new DirectProvider(name, {
      row,
      node: owner,
      config: () => this.#directConfig(owner, row),
      fetcher: this.bus().fetch,
      idleMs: streamIdleMs,
      ...(this.options.buildProvider !== undefined ? { build: this.options.buildProvider } : {}),
    });
  }

  /** Which seam a selected row means.
   *
   *  A row of the shared `provider` node is dialled in this process (`DirectProvider`), because its
   *  rows are this stack's own and the node would only hand the same request back over the bus. A
   *  `local-provider` row is not: that node is the stack's own endpoint, and the bus is the only path
   *  that knows where it is. A bare name, or none at all, keeps the old bus behaviour, where the node
   *  picks the nearest row itself. */
  #makeProvider(name: string | null): Provider {
    const { node } = ProviderNodes.split(name ?? '');
    if (node === SHARED_PROVIDER_NODE && name !== null) return this.#makeDirectProvider(name);
    return this.#makeNodeProvider(name);
  }

  /** One row of a `provider` node, as the node holds it: what this process dials with.
   *
   *  The rows are filed in the bus history under the *node's* own name, so no other node can read
   *  them; the node's `row` capability - declared for `agent` alone - is the one way to them. What
   *  travels is the row itself. It is never published on a topic and never logged: the only place
   *  the key goes from here is the endpoint's own request. */
  async #directConfig(node: string, row: string): Promise<JsonObject> {
    let reply: { config?: unknown } | null;
    try {
      reply = await this.bus().call<{ config?: unknown } | null>(node, 'row', { name: row });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A node from before direct inference has no `row` at all. Say so, rather than reporting the
      // bus's bare "no such capability" as though the row were the problem.
      if (/no such capability/i.test(message)) {
        throw new Error(
          `the provider node "${node}" cannot hand over row "${row}": it does not serve the "row" capability (${message}) — upgrade @node-agent/provider, or select a local-provider row to go through the bus`,
        );
      }
      throw error;
    }
    const config = reply?.config;
    if (config === undefined || config === null) throw new Error(missingConfig(row, node));
    return config as JsonObject;
  }

  /** The provider this agent has chosen for itself: the row it settled on, the one it stored, or the
   *  one it was created with. Null means it has never chosen: a sub-agent then answers through the
   *  main agent's provider, and follows that choice when it changes. */
  async #ownProviderName(): Promise<string | null> {
    if (this.#providerName !== null) return this.#providerName;
    const stored = this.options.providerName ?? (await this.#loadActiveProvider());
    if (stored !== null) this.#providerName = stored;
    return stored;
  }

  async #loadActiveProvider(): Promise<string | null> {
    if (!this.cache.enabled) return null;
    try {
      const unit = activeProviderStorage(this.bus(), this.unitPrefix);
      await unit.load();
      return unit.revision > 0 && typeof unit.meta.name === 'string' ? unit.meta.name : null;
    } catch {
      return null;
    }
  }

  // settings

  /** What this agent falls back to: its parent's settings (a sub-agent is one of the family), or the
   *  deployment's own defaults - the package's, with the environment's numbers over them when it
   *  names any. */
  get defaults(): AgentSettings {
    if (this.parent !== null) {
      // A sub-agent inherits the family's numbers, but not the two switches: it was started unable to
      // spawn one of its own and with nobody to ask, so that is what its settings say - otherwise its
      // page would offer a switch that is on and does nothing.
      return this.#withinFloor(this.parent.settings);
    }
    return {
      ...DEFAULT_SETTINGS,
      maxAgents:
        this.options.maxAgents ?? envNumber('NODE_AGENT_MAX_AGENTS') ?? DEFAULT_SETTINGS.maxAgents,
      maxInputLengthPerTurn:
        this.options.maxInputPerTurn ??
        envNumber('NODE_AGENT_MAX_INPUT_LENGTH_PER_TURN') ??
        DEFAULT_SETTINGS.maxInputLengthPerTurn,
      // An embedder that handed the runtime a pair starts from it, the way it may start from a cap;
      // a saved value is laid over it like every other field's.
      compressionThreshold:
        this.options.compressionThreshold ?? DEFAULT_SETTINGS.compressionThreshold,
      compressionOverflow: this.options.compressionOverflow ?? DEFAULT_SETTINGS.compressionOverflow,
      compressionTokens: this.options.compressionTokens ?? DEFAULT_SETTINGS.compressionTokens,
      // `NODE_AGENT_MAX_COMPLETION_TOKENS` was the way a deployment capped one answer before there
      // was a setting: it is still the fallback, and a saved value is laid over it.
      compressionNotice: this.options.compressionNotice ?? DEFAULT_SETTINGS.compressionNotice,
      continueNotice: this.options.continueNotice ?? DEFAULT_SETTINGS.continueNotice,
      maxCompletionTokens:
        this.options.maxCompletionTokens ??
        envNumber('NODE_AGENT_MAX_COMPLETION_TOKENS') ??
        DEFAULT_SETTINGS.maxCompletionTokens,
      // `NODE_AGENT_CACHE_SIZE` was the way a deployment sized the cache before there was a setting:
      // it is still the fallback, and a saved value is laid over it.
      cacheSize:
        this.options.cacheSize ?? envNumber('NODE_AGENT_CACHE_SIZE') ?? DEFAULT_SETTINGS.cacheSize,
      cachePageSize: this.options.cachePageSize ?? DEFAULT_SETTINGS.cachePageSize,
      max_steps: this.options.max_steps ?? DEFAULT_SETTINGS.max_steps,
      // The switches default to what an agent could do before they existed. What an embedder passed
      // is the floor: a runtime told it may not spawn cannot turn that back on from its page.
      allowSpawn: this.options.allowSpawn ?? DEFAULT_SETTINGS.allowSpawn,
      allowAskUser: this.options.allowAskUser ?? DEFAULT_SETTINGS.allowAskUser,
      allowSearchCache: DEFAULT_SETTINGS.allowSearchCache,
      radicalForget: DEFAULT_SETTINGS.radicalForget,
      allow_node: DEFAULT_SETTINGS.allow_node,
    };
  }

  /** The same settings with the two switches kept inside what this runtime was started with: a
   *  sub-agent (or an embedder's runtime) may be told it cannot spawn or ask, and neither a stored
   *  unit nor an inherited setting may turn that back on. */
  #withinFloor(settings: AgentSettings): AgentSettings {
    const allowSpawn = this.#startedWith('allowSpawn') && settings.allowSpawn;
    const allowAskUser = this.#startedWith('allowAskUser') && settings.allowAskUser;
    if (allowSpawn === settings.allowSpawn && allowAskUser === settings.allowAskUser)
      return settings;
    return { ...settings, allowSpawn, allowAskUser };
  }

  /** Whether this runtime was started allowed to do one of the two switched things. A sub-agent is
   *  started without both, which is why its own setting can never say otherwise. */
  #startedWith(name: 'allowSpawn' | 'allowAskUser'): boolean {
    return name === 'allowSpawn'
      ? (this.options.allowSpawn ?? true)
      : (this.options.allowAskUser ?? true);
  }

  /** The settings in force here: what this agent falls back to, with its own saved choices over it,
   *  kept inside what it was started with (the two switches have a floor no save can lift).
   *  Synchronous on purpose - the input limit is read per tool answer, the sub-agent cap per spawn - and
   *  cheap: it is a handful of fields laid over another handful. */
  get settings(): AgentSettings {
    return this.#withinFloor(effectiveSettings(this.defaults, this.#stored));
  }

  /** Put the numbers a component reads for itself in force: the cache's cap and a model's compression
   *  pair. Both are built once, so a save would otherwise sit in storage with nothing reading it;
   *  this is what makes "a saved setting is in force from the next turn on" true for them too. */
  async applyRuntimeSettings(propagate = true): Promise<void> {
    const settings = this.settings;
    if (this.cache.maxSize !== settings.cacheSize) await this.cache.setMaxSize(settings.cacheSize);
    if (this.cache.pageSize !== settings.cachePageSize)
      this.cache.setPageSize(settings.cachePageSize);
    if (this.model !== null) {
      this.model.setCompression(
        settings.compressionThreshold,
        settings.compressionTokens,
        settings.compressionOverflow,
      );
      this.model.setMaxCompletionTokens(
        settings.maxCompletionTokens > 0 ? settings.maxCompletionTokens : null,
      );
      this.model.setCompressionNotice(settings.compressionNotice);
      this.model.setMaxInputLength(settings.maxInputLengthPerTurn);
      this.model.setContinueNotice(settings.continueNotice);
      this.model.setRadicalForget(settings.radicalForget);
    }
    // The two switches are read per round (the tools the model is offered) and per call (the refusal
    // a tool that is off answers), so handing them to the environment is all a save has to do.
    this.env?.gate({
      allowAskUser: this.allowAskUser,
      allowSpawn: this.allowSpawn(),
      allowSearchCache: settings.allowSearchCache,
      allow_node: settings.allow_node,
    });
    // A child inherits what it did not set, so a save made here reaches the children's own cache
    // and model too: the numbers a sub-agent runs on are the parent's new ones from the next round.
    if (propagate) await this.group.settingsChanged(this);
  }

  /** Read this agent's own unit once, when the runtime starts. A unit that cannot be read is a unit
   *  that was never written: the agent starts on its defaults rather than not starting at all. */
  async #loadSettings(): Promise<void> {
    if (!this.cache.enabled) return;
    try {
      const unit = settingsStorage(this.bus(), this.unitPrefix);
      await unit.load();
      if (unit.revision > 0) {
        this.#stored = readStoredSettings(unit.meta);
        this.#settingsRevision = unit.revision;
      }
    } catch {
      // A history node that cannot answer leaves the defaults in force.
    }
  }

  /** Read or change this agent's settings: `get` answers what is in force, and `update` saves the
   *  fields it was given (or, with `reset`, forgets every one of them). */
  async handleSettings(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ready();
    const action = String(args.action ?? 'get');
    if (action === 'get') return await this.#settingsAnswer();
    if (action !== 'update') {
      throw new Error(`unknown settings action "${action}": use get or update`);
    }
    if (args.reset === true) {
      await this.#resetSettings();
      return await this.#settingsAnswer();
    }
    const given: Record<string, unknown> = { ...args };
    delete given.action;
    delete given.agent;
    const { values, problems } = parseSettingsPatch(given, true);
    if (problems.length > 0) throw new Error(`cannot save settings: ${problems.join('; ')}`);
    // A switch this runtime was started without cannot be turned on from a page: a sub-agent never
    // starts one of its own and has nobody to ask, so saving `true` would write a value nothing reads.
    const floor: string[] = [];
    if (values.allowSpawn === true && !this.#startedWith('allowSpawn')) {
      floor.push(
        'allowSpawn cannot be turned on: this agent was started unable to start sub-agents',
      );
    }
    if (values.allowAskUser === true && !this.#startedWith('allowAskUser')) {
      floor.push('allowAskUser cannot be turned on: this agent was started with nobody to ask');
    }
    if (floor.length > 0) throw new Error(`cannot save settings: ${floor.join('; ')}`);
    if (Object.keys(values).length === 0) {
      throw new Error(
        'cannot save settings: no setting was given (send one of ' +
          `${SETTINGS_NAMES.join(', ')}, or reset: true)`,
      );
    }
    await this.#saveSettings(values);
    return await this.#settingsAnswer();
  }

  /** What the page and any other caller is told: the settings in force, what they fall back to, what
   *  a save of each one costs, and the provider row that is in force (read, never chosen here - the
   *  `provider` capability is the one place a provider is switched). */
  async #settingsAnswer(): Promise<Record<string, unknown>> {
    let active = '';
    try {
      const listed = await providerState(this.scope, this.unitPrefix, 'list', undefined);
      active = typeof listed.active === 'string' ? listed.active : '';
    } catch {
      // A bus without a provider node still has settings.
    }
    return {
      // Which agent these are: a sub-agent's page hides the three fields that only mean something
      // for an agent that may start one of its own (the cap and the two switches), because for it
      // they are not knobs at all.
      agent: { name: this.name, parent: this.parent?.name ?? null },
      settings: this.settings,
      defaults: this.defaults,
      provider: { active },
      live: [...LIVE_SETTINGS],
      restartRequired: [...RESTART_REQUIRED_SETTINGS],
      persistent: this.cache.enabled,
    };
  }

  /** Save a patch. The unit is written with the revision this process last saw, so a save that lost a
   *  race is refused instead of overwriting what the other writer said; the retry then reads their
   *  unit again and lays this patch over it, which keeps both writers' fields. `replace` is what a
   *  reset is: the patch becomes the whole unit rather than a layer over what was there. */
  async #saveSettings(values: SettingsPatch, replace = false): Promise<void> {
    if (!this.cache.enabled) {
      this.#stored = replace ? values : mergePatches(this.#stored, values);
      await this.applyRuntimeSettings();
      return;
    }
    for (let attempt = 1; attempt <= SETTINGS_SAVE_ATTEMPTS; attempt += 1) {
      const merged = replace ? values : mergePatches(this.#stored, values);
      const unit = settingsStorage(this.bus(), this.unitPrefix);
      await unit.load();
      const expected = this.#settingsRevision ?? 0;
      if (unit.revision !== expected) {
        if (attempt === SETTINGS_SAVE_ATTEMPTS) {
          throw new Error('the settings changed concurrently');
        }
        // Someone else wrote first: their unit is the new base, and this patch goes over it.
        this.#stored = readStoredSettings(unit.meta);
        this.#settingsRevision = unit.revision > 0 ? unit.revision : undefined;
        continue;
      }
      try {
        unit.meta = settingsUnit(merged);
        await unit.save();
      } catch (error) {
        if (attempt === SETTINGS_SAVE_ATTEMPTS) throw error;
        await unit.load();
        this.#stored = readStoredSettings(unit.meta);
        this.#settingsRevision = unit.revision > 0 ? unit.revision : undefined;
        continue;
      }
      this.#stored = merged;
      this.#settingsRevision = unit.revision;
      // The cache and the model are already built: hand them the numbers this save put in force.
      await this.applyRuntimeSettings();
      return;
    }
  }

  /** Forget every stored value: the unit is written empty rather than deleted, so the same revision
   *  rule covers a reset, and the agent falls back to its parent's settings or its deployment's. */
  async #resetSettings(): Promise<void> {
    await this.#saveSettings({}, true);
  }

  // chat

  /** Queue a message and answer with the lines its turn added.
   *
   *  `value` is what `msg` carried: one message, or a list of them. A list is the caller's own
   *  exchange, filed line for line in the order it came in, and the turn answers its last line. */
  async chat(
    value: unknown,
    meta: ChatMeta = {},
    priorityValue: unknown = QUEUE,
  ): Promise<Message[]> {
    await this.ready();
    const priority = priorityOf(priorityValue);
    const messages = this.#stamped(value, meta);
    await this.#ensureModel();
    // The promise exists before the line joins the queue: a turn that runs to its end inside the
    // first microtasks must find a place to answer already there.
    let settle!: { resolve: (messages: Message[]) => void; reject: (error: Error) => void };
    const answered = new Promise<Message[]>((resolve, reject) => {
      settle = { resolve, reject };
    });
    agentLog('debug', 'message.queued', {
      agent: this.name,
      priority,
      messages: messages.length,
      bytes: bytesOf(messages),
    });
    this.#enqueue(messages, priority, settle);
    this.#startPump();
    return await answered;
  }

  /** Queue a message without waiting for the turn it starts: one message, or a list of them. */
  async chatNoWait(
    value: unknown,
    meta: ChatMeta = {},
    priorityValue: unknown = QUEUE,
  ): Promise<string> {
    await this.ready();
    const priority = priorityOf(priorityValue);
    const messages = this.#stamped(value, meta);
    await this.#ensureModel();
    agentLog('debug', 'message.queued', {
      agent: this.name,
      priority,
      messages: messages.length,
      bytes: bytesOf(messages),
    });
    this.#enqueue(messages, priority);
    this.#startPump();
    return priority === 'interpret' ? 'interpreted' : 'queued';
  }

  /** The lines as the agent files them: every one of them says who handed it over, whether the
   *  caller sent one message or a list of them. The text the caller wrote is kept as it is, one
   *  blank line under the `FROM`/`TIME` line. */
  #stamped(value: unknown, meta: ChatMeta): Message[] {
    const messages = messagesOf(value);
    if (!this.settings.addMetaInfo) return messages;
    for (const line of messages)
      line.content = addMetaInfo(meta.from ?? 'unknown', line.content ?? '');
    return messages;
  }

  #enqueue(
    messages: readonly Message[],
    priority: Priority,
    settle: { resolve: (messages: Message[]) => void; reject: (error: Error) => void } = {
      resolve: () => undefined,
      reject: () => undefined,
    },
  ): Round {
    this.#seq += 1;
    const round: Round = {
      messages,
      priority,
      seq: this.#seq,
      start: 0,
      resolve: settle.resolve,
      reject: settle.reject,
    };
    this.#touch();
    this.#queue.push(round);
    this.#sortQueue();
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
    return round;
  }

  #sortQueue(): void {
    this.#queue.sort(
      (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.seq - b.seq,
    );
  }

  /** The messages waiting behind the turn that is running, in the order the loop will read them. */
  queuedMessages(): Message[] {
    return [...this.#queue]
      .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.seq - b.seq)
      .flatMap((round) => [...round.messages]);
  }

  // the loop

  async #nextRound(): Promise<Round | null> {
    if (this.#queue.length > 0) return this.#queue.shift() as Round;
    if (this.#closed) return null;
    await new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    if (this.#closed || this.#queue.length === 0) return null;
    return this.#queue.shift() as Round;
  }

  /** Take every `interpret` line waiting, in queue order, stopping at the first `queue` line. */
  #takeInterpret(): Round[] {
    const taken: Round[] = [];
    while (this.#queue.length > 0) {
      const head = this.#queue[0] as Round;
      if (head.priority !== 'interpret') break;
      taken.push(this.#queue.shift() as Round);
    }
    return taken;
  }

  /** Start the turn pump and keep its promise; nothing else calls it. */
  #startPump(): void {
    if (this.#pumping) return;
    this.#pumpDone = this.#pump();
  }

  async #pump(): Promise<void> {
    if (this.#pumping) {
      return;
    } else {
      this.#pumping = true;
    }
    let turnEnded = true;
    let steps = 0;
    try {
      while (!this.#closed) {
        if (turnEnded) {
          const round = await this.#nextRound();
          if (round === null) {
            break;
          } else {
            await this.#startRoundSafely(round);
            steps = 0;
          }
        } else {
          for (const round of this.#takeInterpret()) await this.#startRoundSafely(round);
        }

        // A stack starts with one system line: its instruction. That line is the history the next
        // turn needs, not a prompt to answer. Keep it and end the round without asking the model.
        const model = this.model;
        const onlySystemPrompt =
          model !== null && model.messages.length === 1 && model.messages.at(0)?.role === 'system';
        const maxSteps = this.settings.max_steps;
        if (onlySystemPrompt) {
          agentLog('debug', 'turn.system-only', { agent: this.name });
          turnEnded = true;
          this.#finish(null);
          this.#markIdle();
          this.#armIdleExit();
          continue;
        } else if (maxSteps > 0 && steps >= maxSteps) {
          agentLog('warn', 'turn.max-steps', { agent: this.name, maxSteps });
          if (model !== null) {
            await model
              .pushMessages([
                {
                  role: 'system',
                  content: `maximum number of model steps (${maxSteps}) reached; the turn ends here`,
                },
              ])
              .catch(() => undefined);
          } else {
            agentLog('warn', 'turn.max-steps.no-model', { agent: this.name });
          }
          turnEnded = true;
          this.#finish(null);
          this.#markIdle();
          this.#armIdleExit();
          continue;
        } else {
          const beforeRound = (): boolean => {
            if (maxSteps > 0 && steps >= maxSteps) return false;
            steps += 1;
            return true;
          };

          let error: Error | null = null;
          let ended = true;
          const controller = new AbortController();
          this.#step = { controller, tool: null };
          try {
            ended = await this.#chatStep(controller.signal, beforeRound);
          } catch (caught) {
            error = caught instanceof Error ? caught : new Error(String(caught));
            ended = true;
          } finally {
            this.#step = null;
            this.#duringStop = false;
          }
          turnEnded = ended;

          if (turnEnded) {
            if (error !== null) {
              await this.#recordFailure(error);
            } else {
              agentLog('debug', 'turn.end', { agent: this.name });
            }
            this.#finish(error);
            this.#markIdle();
            this.#armIdleExit();
          } else {
            agentLog('debug', 'turn.continues', { agent: this.name, steps });
          }
        }
      }
    } finally {
      this.#pumping = false;
      this.#markIdle();
    }
  }

  /** Cancel a pending idle retirement: a new line is about to join the queue. */
  #touch(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  /** After a turn, a sub-agent with nothing queued may close itself when it has been idle long enough. */
  #armIdleExit(): void {
    this.#touch();
    if (this.#closed || this.#step !== null || this.#queue.length > 0) return;
    const after = this.options.idleDestroyMs ?? DEFAULT_IDLE_DESTROY_MS;
    if (after <= 0) return;
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      void this.#retireIfIdle();
    }, after);
    this.#idleTimer.unref?.();
  }

  async #retireIfIdle(): Promise<void> {
    if (this.#closed || this.#step !== null || this.#queue.length > 0) return;
    try {
      await this.group.retireAgent(this.name);
    } catch (error) {
      agentLog('warn', 'agent.retire.failed', {
        agent: this.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Resolves once no turn is running: every chat caller has its answer, so a caller may close the
   *  runtime (and let the context drop it) without cutting anyone's reply short. */
  #idle(): Promise<void> {
    if (this.#step === null && this.#waiting.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.#idleWaiters.push(resolve));
  }

  #markIdle(): void {
    for (const waiter of this.#idleWaiters.splice(0)) waiter();
  }

  async #startRound(round: Round): Promise<void> {
    agentLog('debug', 'turn.start', {
      agent: this.name,
      seq: round.seq,
      priority: round.priority,
      messages: round.messages.length,
      bytes: bytesOf(round.messages),
    });
    // Registered before the first await: if writing the line fails, the turn's cleanup still sees
    // this unit and answers its caller instead of leaving it waiting forever.
    this.#waiting.push(round);
    const model = await this.#ensureModel();
    // Every line is filed as it came in, in one write: a caller that handed over an exchange keeps
    // the order it wrote, and each line longer than the input cap is cached the way one line is.
    const lines: Message[] = [];
    for (const line of round.messages) {
      const message: Message = { ...line };
      if (typeof message.content === 'string') {
        const [trimmed] = await this.shrink([message.content], this.#maxInput());
        message.content = trimmed ?? '';
      }
      lines.push(message);
    }
    await model.pushMessages(lines);
    round.start = model.messages.total;
  }

  /** Start one round, answering its caller if the line cannot be written: a round that is waiting on
   *  a history that vanished must fail the request, not leave the caller silent until its deadline. */
  async #startRoundSafely(round: Round): Promise<void> {
    try {
      await this.#startRound(round);
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error(String(caught));
      agentLog('error', 'turn.start.failed', { agent: this.name, seq: round.seq, error });
      const at = this.#waiting.indexOf(round);
      if (at >= 0) this.#waiting.splice(at, 1);
      round.reject(error);
    }
  }

  /** One model round, then the tools it asked for. A stopped round keeps its partial answer. */
  async #chatStep(signal: AbortSignal, beforeRound?: () => boolean): Promise<boolean> {
    const started = Date.now();
    const model = await this.#ensureModel();
    const tools = this.env?.tools ?? [];
    agentLog('debug', 'step.start', { agent: this.name, tools: tools.length });
    const { message, canceled: streamed } = await this.#runRound(model, tools, signal, beforeRound);
    agentLog('debug', 'step.end', {
      agent: this.name,
      canceled: streamed,
      calls: message.tool_calls?.length ?? 0,
      ms: Date.now() - started,
    });
    let canceled = streamed;
    const calls = message.tool_calls ?? [];

    if (!canceled) {
      const results: { id: string; content: string }[] = [];
      for (const call of calls) {
        const toolStarted = Date.now();
        agentLog('debug', 'tool.start', { agent: this.name, tool: call.function.name });
        if (this.#step !== null) this.#step.tool = call;
        let content: string;
        try {
          // The turn's signal goes with the call: a node that has not answered when the user
          // presses stop is left behind, and the model reads a cancellation instead.
          content = await (this.env as AgentBusEnv).execute(call, signal);
        } catch (error) {
          content = signal.aborted
            ? CANCELLED
            : `Error: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (this.#step !== null) this.#step.tool = null;
        agentLog('debug', 'tool.end', {
          agent: this.name,
          tool: call.function.name,
          ok: !content.startsWith('Error:'),
          ms: Date.now() - toolStarted,
        });
        if (signal.aborted) canceled = true;
        results.push({ id: call.id, content });
        if (canceled) break;
      }
      // One cap for the round, divided between the results that are over it: a short result stays
      // whole, and a long one is trimmed to what the round could spare for it.
      const trimmed = await this.shrink(
        results.map((result) => result.content),
        this.#maxInput(),
      );
      // A round that asked for no tool has nothing to answer, and an empty push would commit an
      // empty line to the transcript.
      if (results.length > 0) {
        await model.pushMessages(
          results.map((result, index) => ({
            role: 'tool' as const,
            tool_call_id: result.id,
            content: trimmed[index] ?? '',
          })),
        );
      }
    }

    if (canceled) {
      // A line written between an assistant's tool_calls and the tool lines answering it makes the
      // transcript invalid, so the unanswered calls are closed first, at a round boundary.
      await model.appendUnclosedToolResults(CANCELLED);
      await model.pushMessages([{ role: 'system', content: 'aborted by user' }]);
      return true;
    }
    return calls.length === 0;
  }

  /** One model round with its stream closed whatever happens: a round that raised after publishing
   *  some deltas still has to tell the page to stop drawing a tail that will never be committed, and
   *  a stopped round says so in the event that ends it. */
  async #runRound(
    model: CachedModel,
    tools: readonly ToolSpec[],
    signal: AbortSignal,
    beforeRound?: () => boolean,
  ): Promise<{ message: Message; canceled: boolean }> {
    let round: { message: Message; canceled: boolean };
    try {
      round = await model.chatStream(tools, { signal, beforeRound });
    } catch (error) {
      this.#endStream(signal.aborted);
      throw error;
    }
    this.#endStream(round.canceled);
    return round;
  }

  /** Put a round that raised into the transcript, so the turn does not end on silence. */
  async #recordFailure(error: Error): Promise<void> {
    const model = this.model;
    if (model === null) return;
    try {
      await model.pushMessages([
        { role: 'system', content: `the model round failed: ${error.message}` },
      ]);
    } catch {
      // A transcript that cannot be written must not fail the turn twice.
    }
  }

  #finish(error: Error | null): void {
    agentLog(error === null ? 'info' : 'error', 'turn.end', {
      agent: this.name,
      ok: error === null,
      messages: this.model?.messages.total,
      error,
    });
    const model = this.model;
    const end = model === null ? 0 : model.messages.total;
    const waiting = this.#waiting.splice(0);
    for (const round of waiting) {
      if (error !== null) {
        round.reject(error);
        continue;
      }
      const lines = model === null ? [] : model.messages.absoluteSlice(round.start, end);
      round.resolve(lines);
    }
  }

  /** The text each line is committed with: a line longer than its share of `maxLength` is kept
   *  whole in the cache and comes back as its head, a warning naming the entry, and its tail.
   *
   *  Lines handed over together -- one round's tool results -- share the one cap: the short ones
   *  are returned as they are, and what they leave is divided between the ones over it, so a result
   *  is trimmed for being long, never for having travelled with others. */
  async shrink(contents: unknown[], maxLength: number): Promise<string[]> {
    /** How much of `budget` each of `lengths` gets: one short enough to fit its even share keeps what
     *  it needs, and whatever the short ones leave is divided between the rest. Every line ends up
     *  with a share it actually fits in, or -- when none of them fit -- with the even share. */
    const shareBudget = (lengths: number[], budget: number): number[] => {
      const shares = new Array<number>(lengths.length).fill(0);
      let pending = lengths.map((_, index) => index);
      let remaining = budget;
      while (pending.length > 0) {
        const even = Math.floor(remaining / pending.length);
        const small = pending.filter((index) => (lengths[index] ?? 0) <= even);
        if (small.length === 0) {
          for (const index of pending) shares[index] = even;
          break;
        }
        for (const index of small) {
          const length = lengths[index] ?? 0;
          shares[index] = length;
          remaining -= length;
        }
        pending = pending.filter((index) => !small.includes(index));
      }
      return shares;
    };

    /** One line under its `budget`: head, a warning naming the cache entry, tail. The warning, and
     *  the four newlines the join puts around it, come out of the same budget -- counted in
     *  characters, the unit the cuts are made in -- so the line handed over fits it. A budget too
     *  small to hold the warning leaves nothing to keep, and the line is the warning alone. */
    const trim = async (text: string, budget: number): Promise<string> => {
      const length = charCount(text);
      if (length <= budget) return text;
      const entry = await this.cache.add(text);
      // How much of it one read_cache call can carry, so the model knows how much of the rest
      // there is before it asks for the first piece.
      const perRead = this.cache.charsPerRead(budget);
      // A budget smaller than the cap means the line is sharing it with the round's other results:
      // unsaid, the model reads this as the whole allowance and plans its reads on the wrong number.
      const shared =
        budget < maxLength
          ? ` ${budget} chars is this result's share of the turn's ${maxLength}.`
          : '';
      // Short: every character of this warning is a character the model reads instead of its text.
      // It says what was cut and what is left: the head and the tail stay, the middle goes -- a
      // model that reads the warning as "the end is missing" edits text it cannot see.
      const warningFor = (kept: boolean): string =>
        `<warning>Trimmed: over ${budget} chars. ` +
        (kept
          ? 'The middle was cut out: the head and the tail are kept here. '
          : 'No room to keep any of the text here. ') +
        `Whole text (${length} characters) is in cache entry ` +
        `${entry}: read_cache reads ${perRead} characters a call, from an offset.${shared}</warning>`;
      let warning = warningFor(true);
      let keep = Math.max(0, Math.floor((budget - charCount(warning) - 4) / 2));
      if (keep === 0) {
        // No room for the head/tail wording and any text: say what is true -- nothing is kept.
        warning = warningFor(false);
        keep = 0;
      }
      return [headOf(text, keep), '', warning, '', tailOf(text, keep)].join('\n');
    };

    const texts = contents.map((content) =>
      typeof content === 'string' ? content : String(content ?? ''),
    );
    const shares = shareBudget(
      texts.map((text) => charCount(text)),
      maxLength,
    );
    const out: string[] = [];
    for (let at = 0; at < texts.length; at += 1) {
      out.push(await trim(texts[at] ?? '', shares[at] ?? 0));
    }
    return out;
  }

  /** One line longer than this does not go to the model whole: this agent's own setting, the one the
   *  embedder handed it, NODE_AGENT_MAX_INPUT_LENGTH_PER_TURN, or 8192 characters. */
  #maxInput(): number {
    return this.settings.maxInputLengthPerTurn;
  }

  // reads

  status(): AgentStatus {
    const model = this.model;
    const live = this.#live;
    return {
      state: this.phase(),
      queued: this.queuedMessages(),
      usage: { ...(model?.usage ?? emptyUsage()) },
      stream: live === null ? null : { id: live.id, messageId: live.messageId, seq: live.seq },
    };
  }

  phase(): 'idle' | 'generating' | 'tool' | 'stopping' {
    if (this.#duringStop) return 'stopping';
    if (this.#step === null) return 'idle';
    return this.#step.tool !== null ? 'tool' : 'generating';
  }

  /** Cut the turn that is running short, and answer its callers before returning. */
  async stop(): Promise<string> {
    agentLog('info', 'agent.stop', { agent: this.name });
    const step = this.#step;
    if (step === null) return 'nothing to stop';
    this.#duringStop = true;
    step.controller.abort(new Error('stopped by user'));
    await this.#idle();
    return 'stopped';
  }

  /** Stop and close: nothing queued runs, and every caller is answered. */
  close(): Promise<void> {
    // Idle retirement and shutdown can reach the same runtime. One close, and every caller waits
    // for that one, so the model cache is not written twice and a destroy cannot overtake it.
    if (this.#closing === null) this.#closing = this.#closeOnce();
    return this.#closing;
  }

  async #closeOnce(): Promise<void> {
    agentLog('info', 'agent.close', {
      agent: this.name,
      parent: this.parent?.name,
      phase: this.phase(),
      queued: this.#queue.length,
      waiting: this.#waiting.length,
    });
    this.#closed = true;
    this.#touch();
    // A page still drawing a tail has to be told the turn it was watching is over.
    this.#endStream(true);
    this.#step?.controller.abort(new Error('agent is closed'));
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
    const error = new Error('agent is closed');
    for (const round of this.#queue.splice(0)) round.reject(error);
    for (const round of this.#waiting.splice(0)) round.reject(error);
    for (const ask of this.#asks.values()) {
      if (ask.timer !== undefined) clearTimeout(ask.timer);
      ask.settle(null);
    }
    this.#asks.clear();
    // A turn cut short may still be saving a transcript line: wait for the pump to end before
    // close() answers. A destroy deletes the units right after this and would otherwise read a
    // count that line has not advanced yet, leaving it behind for the next agent of that name.
    try {
      await this.#pumpDone;
    } catch {
      // A pump that failed has already answered its callers; close is not a second error.
    }
    const model = this.model;
    this.model = null;
    if (model !== null) {
      try {
        await model.close();
      } catch (error) {
        agentLog('warn', 'model.cache.failed', {
          agent: this.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.#markIdle();
  }

  // events

  /** Stream events arrive on `provider.stream.<id>`, one topic per request the provider started.
   *  The id is the whole address: an event for a stream this process is not waiting on is dropped
   *  by the hub, and no fixed topic outlives the request that caused it. */
  handleEvent(topic: string, value: unknown): void {
    if (!topic.startsWith(STREAM_TOPIC_PREFIX)) return;
    this.hub.deliver(value);
  }

  // the reader's answers

  /** Put one question in front of the reader and wait; answers the tool's text. */
  async ask(callId: string | undefined, args: Record<string, unknown>): Promise<string> {
    if (!this.allowAskUser) return 'ask_user is switched off for this agent';
    const title = String(args.title ?? '').trim();
    if (title === '') return 'ask_user needs a "title": the one-line heading of the question';

    const selections = Array.isArray(args.selections)
      ? args.selections.map((one) => String(one))
      : [];
    const asked = args.input;
    const mode =
      asked === 'button' || asked === 'text' ? asked : selections.length > 0 ? 'button' : 'text';
    if (mode === 'button' && selections.length === 0) {
      return 'ask_user asked for "button" input but named no selections: add them, or ask for "text"';
    }

    const timeout = args.timeout_seconds;
    let seconds: number | null;
    // No setting behind this any more: an ask waits ASK_TIMEOUT_SECONDS (five minutes) unless the
    // model gave the question a deadline of its own.
    if (timeout === undefined || timeout === null) seconds = ASK_TIMEOUT_SECONDS;
    else if (typeof timeout !== 'number' || Number.isNaN(timeout)) {
      return `ask_user needs "timeout_seconds" to be a number of seconds, got ${String(timeout)}`;
    } else seconds = timeout <= 0 ? null : timeout;

    const fallback = args.default;
    if (Array.isArray(fallback) || (typeof fallback === 'object' && fallback !== null)) {
      return 'ask_user needs "default" to be that one answer, not a list or an object';
    }
    const carried =
      fallback === undefined || fallback === null ? null : String(fallback).trim() || null;

    this.#askSeq += 1;
    const id = callId !== undefined && callId !== '' ? callId : `ask${this.#askSeq}`;
    const question = {
      id,
      title,
      content: String(args.content ?? ''),
      selections,
      input: mode,
      deadline: seconds === null ? null : utcIn(seconds),
      ...(carried !== null ? { default: carried } : {}),
    };

    const early = this.#earlyAnswers.get(id);
    this.#earlyAnswers.delete(id);

    this.bus().publish(this.identity.topic, { type: 'ask', message: question });

    const answer = early ?? (await this.#awaitAnswer(id, seconds, carried));
    if (answer === null) {
      this.#timedOut.set(id, carried);
      if (this.#timedOut.size > 16)
        this.#timedOut.delete(this.#timedOut.keys().next().value as string);
      this.bus().publish(this.identity.topic, {
        type: 'ask_timeout',
        message: { id, default: carried },
      });
      return JSON.stringify({ answered: false, reason: 'timeout', answer: carried });
    }
    return mode === 'button' ? `user chose: "${answer}"` : `user answered: "${answer}"`;
  }

  async #awaitAnswer(
    id: string,
    seconds: number | null,
    carried: string | null,
  ): Promise<string | null> {
    return await new Promise<string | null>((resolve) => {
      const pending: PendingAsk = {
        id,
        input: 'button',
        default: carried,
        deadline: seconds === null ? null : utcIn(seconds),
        settle: (answer) => {
          this.#asks.delete(id);
          resolve(answer);
        },
      };
      if (seconds !== null) {
        pending.timer = setTimeout(() => pending.settle(null), seconds * 1000);
        pending.timer.unref?.();
      }
      this.#asks.set(id, pending);
    });
  }

  /** The page's way back in: the answer to a question this agent asked. */
  answer(args: Record<string, unknown>): string {
    const id = String(args.id ?? '');
    const answer = String(args.answer ?? '').trim();
    if (id === '' || answer === '') {
      throw new Error("agent.answer needs {id, answer}: the question's id and the reply");
    }
    if (this.#timedOut.has(id)) {
      const carried = this.#timedOut.get(id) ?? null;
      const used = carried !== null ? ` and used the default "${carried}"` : '';
      throw new Error(`question "${id}" ran out of time${used}: the turn has already carried on`);
    }
    const pending = this.#asks.get(id);
    if (pending === undefined) {
      if (this.#step !== null) {
        this.#earlyAnswers.set(id, answer);
        return `held the answer to "${id}" until its question is asked`;
      }
      throw new Error(`no question is waiting with id "${id}"`);
    }
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.settle(answer);
    return answer;
  }

  // providers

  /** The named clock a transcript line carries, for a caller that wants it. */
  static now(): string {
    return utcNow();
  }
}
