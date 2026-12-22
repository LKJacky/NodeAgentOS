// What a tool call does: the three bus tools, the two cache tools, the question only a person can
// answer, and - on a root agent - the two that start and stop a sub-agent. A tool answer is text: a
// node may answer with any JSON, and the model reads text.
import type { BindingScope, CapabilityEntry } from '@node-agent/sdk';
import type { Cache, CacheMatch } from './cache.js';
import { asText } from './helpers.js';
import { agentNameOf } from './names.js';
import { ASK_USER_TOOL, NODE_TOOLS, SPAWN_TOOLS, TOOLS } from './tools.js';
import type { ToolCall, ToolSpec } from './types.js';

/** How much of a tool description the compact index keeps: enough to choose a tool, short enough
 *  that every tool is named before the turn's input limit trims the answer. */
const BRIEF_CHARS = 50;

/** One line of prose, with the wrapping the source uses collapsed away. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The opening of a description, cut at a word when it is too long for the index. */
function brief(text: string, limit = BRIEF_CHARS): string {
  const line = oneLine(text);
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** One JSON-Schema type, in the short form the index uses. */
function parameterType(schema: unknown): string {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return 'unknown';
  const shape = schema as { type?: unknown; items?: unknown; enum?: unknown };
  if (typeof shape.type === 'string' && shape.type !== '') {
    if (shape.type !== 'array') return shape.type;
    return `array<${parameterType(shape.items)}>`;
  }
  if (Array.isArray(shape.enum) && shape.enum.length > 0) {
    return shape.enum.every((value) => typeof value === 'string') ? 'string' : 'unknown';
  }
  return 'unknown';
}

/** Every argument a tool takes: `name: type` when required, `name?: type` when optional. */
function parameterList(tool: ToolSpec): string {
  const schema = tool.function.parameters as {
    properties?: Record<string, unknown>;
    required?: unknown;
  };
  const properties = schema.properties;
  if (properties === undefined || properties === null || Array.isArray(properties)) return '';
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name): name is string => typeof name === 'string')
      : [],
  );
  return Object.entries(properties)
    .map(([name, value]) => `${name}${required.has(name) ? '' : '?'}: ${parameterType(value)}`)
    .join(', ');
}

/** The agent a call names in its `agent` argument, or '' when it names none. */
function agentNamed(args: Record<string, unknown>): string {
  return typeof args.agent === 'string' ? agentNameOf(args.agent.trim()) : '';
}

/** Whether a capability takes an `agent` argument: the only ones a call can aim at one agent. */
function takesAgent(entry: UsableEntry): boolean {
  const schema = entry.parameters as { properties?: Record<string, unknown> };
  return schema.properties !== undefined && Object.hasOwn(schema.properties, 'agent');
}

/** One line of the bus directory, as the model is shown it. */
export type UsableEntry = {
  node: string;
  /** The capability's local name on that node, e.g. `chat`; `run_on_node` takes it as `tool_name`. */
  tool: string;
  desc: string;
  parameters: Record<string, unknown>;
};

/** What a stopped turn's tool call answers with: the model reads it as text like any other result. */
export const CANCELLED = 'cancelled by user';

/** Wait for `wait`, but answer at once when `signal` aborts. A node's tool may have no way to be
 *  cancelled, and a stopped turn must not go on waiting for it: the call keeps running behind the
 *  answer, and whatever it says later is dropped. */
async function untilAborted<T>(
  wait: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | string> {
  if (signal === undefined) return await wait;
  if (signal.aborted) {
    void wait.catch(() => {});
    return CANCELLED;
  }
  return await new Promise<T | string>((resolve, reject) => {
    const stop = (): void => resolve(CANCELLED);
    signal.addEventListener('abort', stop, { once: true });
    wait.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/** What the environment needs from the runtime it belongs to. */
export interface EnvHost {
  /** The bus name the whole family shares: one tenant registers one identity, so the node the
   *  directory lists for this agent is the node every agent of the family runs on. */
  readonly busName?: string;
  /** The name this agent answers to in an `agent` argument: the root's own name for the main agent,
   *  the sub-agent's for a child. It is what a call may not name, because that would be the agent
   *  the call is already for. */
  readonly selfName?: string;
  readonly bus: BindingScope;
  readonly cache: Cache;
  /** Put a question in front of the reader and wait; answers the tool's text. */
  ask(callId: string | undefined, args: Record<string, unknown>): Promise<string>;
  /** Start / stop a sub-agent; a host that cannot is why the tools are not offered. */
  spawnAgent?(name: string, icon?: string, provider?: string): Promise<string>;
  destroyAgent?(name: string): Promise<string>;
}

/** What a value has to look like for one JSON-Schema type, or null when it looks right. The names
 *  are the ones a schema uses; anything the schema leaves out is not checked. */
function typeProblem(value: unknown, type: unknown): string | null {
  if (type === 'integer') return Number.isSafeInteger(value) ? null : 'an integer';
  if (type === 'number')
    return typeof value === 'number' && Number.isFinite(value) ? null : 'a number';
  if (type === 'string') return typeof value === 'string' ? null : 'a string';
  if (type === 'boolean') return typeof value === 'boolean' ? null : 'a boolean';
  if (type === 'array') return Array.isArray(value) ? null : 'an array';
  if (type === 'object') {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? null
      : 'an object';
  }
  return null;
}

/** Turn the numbers a model wrote as strings into numbers for one schema's properties, in
 *  place: `"1"` and `" 42 "` turn where the schema says integer or number, `"one"` and
 *  `"1 apple"` stay as they are for the refusal to name. */
function coerceNumbers(
  properties: Record<string, { type?: string }> | undefined,
  args: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string') continue;
    const type = properties?.[key]?.type;
    if (type !== 'integer' && type !== 'number') continue;
    const text = value.trim();
    if (text === '') continue;
    const number = Number(text);
    if (!Number.isFinite(number)) continue;
    if (type === 'integer' && !Number.isSafeInteger(number)) continue;
    args[key] = number;
  }
}

/** How a value is quoted back in a refusal: short, and in JSON so a string reads as a string. */
function shown(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) return String(value);
  return text.length <= 60 ? text : `${text.slice(0, 57)}...`;
}

const NODE_TOOL_NAMES = new Set(NODE_TOOLS.map((tool) => tool.function.name));

/** How many places one search answer keeps per entry, of which the total is `matchCount`: the
 *  same cut `notes.search` makes (MATCHES_PER_DOC there). */
const MATCHES_PER_ENTRY = 3;

export class AgentBusEnv {
  readonly host: EnvHost;
  /** Whether the model is offered `ask_user`, the spawn tools, `search_cache` and `NODE_TOOLS`. Not
   *  readonly: an agent's settings may be saved while it runs, and a switch that is in force from the
   *  next turn is this set (`gate`). */
  #allowAskUser: boolean;
  #allowSpawn: boolean;
  #allowSearchCache: boolean;
  #allow_node: boolean;

  constructor(
    host: EnvHost,
    options: {
      allowAskUser?: boolean;
      allowSpawn?: boolean;
      allowSearchCache?: boolean;
      allow_node?: boolean;
    } = {},
  ) {
    this.host = host;
    this.#allowAskUser = options.allowAskUser ?? true;
    this.#allowSpawn = options.allowSpawn ?? false;
    this.#allowSearchCache = options.allowSearchCache ?? true;
    this.#allow_node = options.allow_node ?? true;
  }

  /** The tools the model is offered right now: the bus and cache tools (search omitted when switched
   *  off; NODE_TOOLS omitted when allow_node is off), the question (unless an agent's settings
   *  switched it off) and the spawn pair (unless it may not, or has no host that could start one).
   *  Read per round, so a switch takes effect on the next one. */
  get tools(): ToolSpec[] {
    let tools = [...TOOLS];
    if (!this.#allowSearchCache) {
      tools = tools.filter((tool) => tool.function.name !== 'search_cache');
    }
    if (!this.#allow_node) {
      tools = tools.filter((tool) => !NODE_TOOL_NAMES.has(tool.function.name));
    }
    if (this.#allowAskUser) tools.push(ASK_USER_TOOL);
    if (this.#allowSpawn && this.host.spawnAgent !== undefined) tools.push(...SPAWN_TOOLS);
    return tools;
  }

  /** Put the switches in force. The runtime calls this when it starts and after every save, so a
   *  switch a page turned off is the one the next round sees. */
  gate(
    options: {
      allowAskUser?: boolean;
      allowSpawn?: boolean;
      allowSearchCache?: boolean;
      allow_node?: boolean;
    } = {},
  ): void {
    if (options.allowAskUser !== undefined) this.#allowAskUser = options.allowAskUser;
    if (options.allowSpawn !== undefined) this.#allowSpawn = options.allowSpawn;
    if (options.allowSearchCache !== undefined) this.#allowSearchCache = options.allowSearchCache;
    if (options.allow_node !== undefined) this.#allow_node = options.allow_node;
  }

  /** Whether `ask_user` is offered at all. */
  get allowAskUser(): boolean {
    return this.#allowAskUser;
  }

  /** Whether the spawn tools are offered at all. */
  get allowSpawn(): boolean {
    return this.#allowSpawn && this.host.spawnAgent !== undefined;
  }

  /** Whether `search_cache` is offered at all. */
  get allowSearchCache(): boolean {
    return this.#allowSearchCache;
  }

  /** Whether `NODE_TOOLS` is offered at all. */
  get allow_node(): boolean {
    return this.#allow_node;
  }

  /** Whether a bus node is this agent itself: one tenant registers one identity, so the node under
   *  the family's name is the one every agent of the family answers on - a sub-agent included. */
  #isOwn(name: string): boolean {
    return name === (this.host.busName ?? '');
  }

  /** What one bus node answers that the model may call: its own list, minus the page and minus the
   *  bus's own policy fields (`callers`, `expose`), which are not part of a tool's schema. A node
   *  that is silent - gone, or refusing - answers nothing, which is also how it drops out of
   *  `list_nodes`. */
  async #capsOf(name: string): Promise<CapabilityEntry[]> {
    let caps;
    try {
      caps = await this.host.bus.listCapabilities(name);
    } catch {
      return [];
    }
    const shown: CapabilityEntry[] = [];
    for (const cap of caps) {
      if (cap.cap === 'ui') continue;
      // Runtime inference uses the bus directly. Models may only list provider rows.
      if ((name === 'provider' || name === 'local-provider') && cap.cap !== 'providers') continue;
      const {
        callers: _callers,
        expose,
        ...parameters
      } = cap.parameters as {
        callers?: unknown;
        expose?: unknown;
      };
      if (expose === false) continue;
      shown.push({ cap: cap.cap, parameters: parameters as CapabilityEntry['parameters'] });
    }
    return shown;
  }

  /** One entry per capability the model may call: the bus directory filtered to what each node
   *  answers. The family's own registration is among them - its capabilities take an `agent`
   *  argument to name a sub-agent, which is how one is reached. */
  async usable(): Promise<UsableEntry[]> {
    const entries: UsableEntry[] = [];
    // What the agent answers to itself, kept apart: it goes after the bus, so a walk over the
    // usable nodes opens with what the agent is here to call and ends with its own work.
    const own: UsableEntry[] = [];
    for (const node of await this.host.bus.listNodes()) {
      if (node.name === 'history') continue;
      const mine = this.#isOwn(node.name);
      for (const cap of await this.#capsOf(node.name)) {
        const entry: UsableEntry = {
          node: node.name,
          tool: cap.cap,
          desc: node.desc,
          parameters: cap.parameters as Record<string, unknown>,
        };
        (mine ? own : entries).push(entry);
      }
    }
    return [...entries, ...own];
  }

  /** Run one tool call the model asked for, and answer the text its result becomes. `signal` is the
   *  turn's: once it aborts, the call is answered early rather than waited on. */
  async execute(call: ToolCall, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted === true) return CANCELLED;
    const name = call.function.name;
    const raw = call.function.arguments;
    let args: unknown;
    try {
      args = JSON.parse(raw === '' ? '{}' : raw);
    } catch {
      return `arguments are not valid JSON: ${raw}`;
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return `arguments are not valid JSON: ${raw}`;
    }
    const toolArgs = args as Record<string, unknown>;

    // A number written as a string means the same number: fix that before judging the call.
    this.coerceArguments(name, toolArgs);
    const refused = this.argumentProblem(name, toolArgs);
    if (refused !== null) return refused;

    if (name === 'list_nodes' || name === 'list_node_tools' || name === 'run_on_node') {
      if (!this.#allow_node) return `${name} is switched off for this agent`;
    }
    if (name === 'whoami') return this.whoami();
    if (name === 'read_all_tools') return this.readAllTools();
    if (name === 'list_nodes') return await this.listNodes();
    if (name === 'list_node_tools') return await this.listNodeTools(toolArgs);
    if (name === 'run_on_node') return await this.runOnNode(toolArgs, signal);
    if (name === 'read_cache') return await this.readCache(toolArgs);
    if (name === 'search_cache') {
      if (!this.#allowSearchCache) return 'search_cache is switched off for this agent';
      return await this.searchCache(toolArgs);
    }
    if (name === 'ask_user') {
      // Switched off in the agent's settings: a tool that is not offered must not be callable either,
      // and the model is told why rather than being left with a tool that hangs.
      if (!this.#allowAskUser) return 'ask_user is switched off for this agent';
      return await untilAborted(this.host.ask(call.id, toolArgs), signal);
    }
    if (name === 'create_agent') return await this.createAgent(toolArgs);
    if (name === 'destroy_agent') return await this.destroyAgent(toolArgs);
    return `no such tool: ${name}`;
  }

  /** Turn the numbers a model wrote as strings into numbers, in place.
   *
   *  A model that sends `"entry": "1"` means the same thing as `"entry": 1`, and refusing that
   *  buys a wasted round rather than a correct call. Only the arguments whose schema says integer
   *  or number are touched, and only when the whole string is that number: `"1"` and `" 42 "` turn,
   *  `"one"` and `"1 apple"` stay as they are and the refusal names them. */
  coerceArguments(name: string, args: Record<string, unknown>): void {
    const tool = this.tools.find((entry) => entry.function.name === name);
    if (tool === undefined) return;
    const schema = (tool.function.parameters ?? {}) as {
      properties?: Record<string, { type?: string }>;
    };
    coerceNumbers(schema.properties, args);
  }

  /** The arguments of one bus capability against the schema its node declared: the same contract
   *  `argumentProblem` holds a built-in tool to, one level down on `run_on_node`'s `tool_args`.
   *  Nothing checked that before, so `notes.read {id, pages: 4}` crossed the bus, the node ignored
   *  `pages` and read the whole document while the model believed it had read one page. A
   *  capability whose schema names no properties at all has no contract to break and is let
   *  through. A required argument left out is not judged here: the capability's own handler
   *  refuses it, in its own words. */
  capabilityProblem(
    address: string,
    entry: UsableEntry,
    args: Record<string, unknown>,
  ): string | null {
    const raw = (entry.parameters as { properties?: unknown } | undefined)?.properties;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const properties: Record<string, { type?: string }> = {
      ...(raw as Record<string, { type?: string }>),
    };
    // Older provider nodes also accepted mutations on the listing capability: `runOnNode` answers
    // that argument itself, so it is known here too.
    if (address === 'provider.providers' || address === 'local-provider.providers') {
      properties.action = { type: 'string' };
    }
    coerceNumbers(properties, args);
    const takes = Object.keys(properties);
    const list = takes.length === 0 ? 'takes no arguments' : `takes ${takes.join(', ')}`;
    const unknown = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
    if (unknown.length > 0) {
      return (
        `${address}: unknown argument${unknown.length === 1 ? '' : 's'} ` +
        `${unknown.join(', ')} -- ${address} ${list}`
      );
    }
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;
      const wanted = typeProblem(value, properties[key]?.type);
      if (wanted !== null) return `${address}: ${key} must be ${wanted}, not ${shown(value)}`;
    }
    return null;
  }

  /** Whether a call's arguments are the ones its schema names, of the type that schema gives.
   *
   *  The answer is the refusal, or null when the call may go ahead. Nothing here was checked before:
   *  a call carrying a name the tool does not take had that argument dropped in silence, so
   *  `read_cache {start: 47, end: 60}` answered one page to a model that believed it had read
   *  fourteen. A schema the model was handed is a promise, and a call that breaks it gets told so. */
  argumentProblem(name: string, args: Record<string, unknown>): string | null {
    const tool = this.tools.find((entry) => entry.function.name === name);
    // A name no tool carries is the dispatch's own to refuse, with its own words.
    if (tool === undefined) return null;
    const schema = (tool.function.parameters ?? {}) as {
      properties?: Record<string, { type?: string }>;
      required?: readonly string[];
    };
    const properties = schema.properties ?? {};
    const takes = Object.keys(properties);
    const list = takes.length === 0 ? 'takes no arguments' : `takes ${takes.join(', ')}`;

    const unknown = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
    if (unknown.length > 0) {
      return (
        `${name}: unknown argument${unknown.length === 1 ? '' : 's'} ` +
        `${unknown.join(', ')} -- ${name} ${list}`
      );
    }
    for (const key of schema.required ?? []) {
      if (args[key] === undefined || args[key] === null) {
        return `${name}: ${key} is required -- ${name} ${list}`;
      }
    }
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || value === null) continue;
      const wanted = typeProblem(value, properties[key]?.type);
      if (wanted !== null) return `${name}: ${key} must be ${wanted}, not ${shown(value)}`;
    }
    return null;
  }

  /** Every tool this agent currently offers: first a compact index that names each one, then the
   *  full definitions. The index comes first because the turn's input limit trims the tail: a model
   *  that receives only the prefix must still learn that every tool exists. */
  readAllTools(): string {
    const tools = this.tools;
    const index = tools.map((tool, position) => {
      const name = tool.function.name;
      const args = parameterList(tool);
      return `${position + 1}. ${name}(${args}) — ${brief(tool.function.description)}`;
    });
    const details = tools
      .map((tool) => `--- ${tool.function.name} ---\n${JSON.stringify(tool, null, 2)}`)
      .join('\n\n');
    return [
      `TOOLS (${tools.length}) — compact index; full definitions follow`,
      ...index,
      '',
      'FULL TOOL DEFINITIONS',
      details,
    ].join('\n');
  }

  /** The agent this turn belongs to: the name a call's `agent` argument takes, and the one a timer
   *  wakes. Every agent of the family shares one bus node, so a sub-agent's name is its own and the
   *  node is said apart. */
  whoami(): string {
    const self = this.host.selfName ?? '';
    if (self === '') return 'this agent has no name';
    const bus = this.host.busName ?? '';
    return bus === '' || bus === self
      ? `you are "${self}"`
      : `you are "${self}", a sub-agent of "${bus}"`;
  }

  async createAgent(args: Record<string, unknown>): Promise<string> {
    const name = String(args.name ?? '').trim();
    if (name === '') return 'create_agent needs a "name"';
    // Its tab has to be told apart from the others, so the drawing is part of creating one - not a
    // nicety a model may leave out and the page then has to invent.
    const icon = typeof args.icon === 'string' ? args.icon.trim() : '';
    if (icon === '') {
      return 'create_agent needs an "icon": the tab drawing as one <svg>...</svg> of SVG source';
    }
    const spawn = this.host.spawnAgent;
    if (spawn === undefined) return 'this agent cannot create sub-agents';
    // Switched off in the agent's settings: the refusal is the tool's answer, in the same shape a
    // runtime that may not spawn gives it, so a call that arrives anyway reads like any other no.
    if (!this.#allowSpawn) {
      return `cannot create "${name}": this agent may not create sub-agents`;
    }
    try {
      const provider = typeof args.provider === 'string' ? args.provider : undefined;
      return await spawn.call(this.host, name, icon, provider);
    } catch (error) {
      return `cannot create "${name}": ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async destroyAgent(args: Record<string, unknown>): Promise<string> {
    const name = String(args.name ?? '').trim();
    if (name === '') return 'destroy_agent needs a "name"';
    const destroy = this.host.destroyAgent;
    if (destroy === undefined) return 'this agent cannot destroy sub-agents';
    try {
      return await destroy.call(this.host, name);
    } catch (error) {
      return `cannot destroy "${name}": ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** Every node this agent can reach, read straight off the bus and filtered to what the model may
   *  call, in the order it should look at them: the bus first, and this agent itself last. */
  async listNodes(): Promise<string> {
    const names: string[] = [];
    const mine: string[] = [];
    for (const node of await this.host.bus.listNodes()) {
      if (node.name === 'history') continue;
      // A node with nothing the model could call is not a node to it.
      if ((await this.#capsOf(node.name)).length === 0) continue;
      (this.#isOwn(node.name) ? mine : names).push(node.name);
    }
    const ordered = [...names, ...mine];
    if (ordered.length === 0) return 'no usable nodes on the bus';
    return ordered.map((name) => `- ${name}`).join('\n');
  }

  async listNodeTools(args: Record<string, unknown>): Promise<string> {
    const node = String(args.node ?? '');
    const entries = (await this.usable()).filter((entry) => entry.node === node);
    if (entries.length === 0) {
      return `no usable node "${node}" (use list_nodes to see what is there)`;
    }
    const lines: string[] = [];
    for (const entry of entries) {
      const schema = { ...entry.parameters };
      const description = schema.description;
      delete schema.description;
      const label = typeof description === 'string' ? description : entry.desc;
      lines.push(`${entry.tool}: ${label ?? ''}\n  parameters: ${JSON.stringify(schema)}`);
    }
    return lines.join('\n');
  }

  /** One capability call on one node. `signal` is the turn's: a node that does not answer is left
   *  behind, with the tool's text saying so. */
  async runOnNode(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const node = String(args.node ?? '');
    const tool = String(args.tool_name ?? '');
    const address = `${node}.${tool}`;
    const entry = (await this.usable()).find((row) => row.node === node && row.tool === tool);
    if (entry === undefined) {
      return `cannot call "${address}": not in the usable list (check list_nodes / list_node_tools)`;
    }
    const toolArgs = args.tool_args;
    const passed =
      typeof toolArgs === 'object' && toolArgs !== null && !Array.isArray(toolArgs)
        ? (toolArgs as Record<string, unknown>)
        : {};
    const refused = this.capabilityProblem(address, entry, passed);
    if (refused !== null) return refused;
    // Older provider nodes also accepted mutations on the listing capability.
    if ((node === 'provider' || node === 'local-provider') && tool === 'providers') {
      if (passed.action !== undefined && passed.action !== 'list') return 'providers is read-only';
    }
    try {
      // An agent is called like every other node: the frame goes on the bus and the node answers
      // it. The one thing this family refuses is a call that would act on the agent making it -
      // naming a sub-agent hands it a turn, naming itself with either chat call would wait for or
      // queue behind the turn in progress, and `stop` would cut it.
      if (node === this.host.busName && takesAgent(entry)) {
        const self = this.host.selfName ?? '';
        const named = agentNamed(passed);
        if (named === self) {
          throw new Error(
            `cannot name "${self}" in "agent": an agent does not act on itself - name one of ` +
              'its sub-agents',
          );
        }
        const selfChat = tool === 'chat' || tool === 'chat_no_wait';
        if (named === '' && self === (this.host.busName ?? '') && (selfChat || tool === 'stop')) {
          throw new Error(
            selfChat
              ? 'this agent cannot chat with itself'
              : 'this agent cannot stop itself: that would cut the turn that is asking',
          );
        }
      }
      const value = await untilAborted(this.host.bus.call(node, tool, passed), signal);
      return asText(value);
    } catch (error) {
      return `tool call failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async readCache(args: Record<string, unknown>): Promise<string> {
    const id = args.id;
    // `offset` is the character to start at and `limit` how many characters to read: the same two
    // arguments `notes.read` takes, so one reading of a read serves both tools.
    const offset = args.offset ?? 0;
    const limit = args.limit ?? this.host.cache.pageSize;
    if (id === undefined || id === null) return await this.listCache();
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) {
      return 'id must be an integer, the number the cache warning named';
    }
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      return 'offset must be a whole number of characters, zero or more';
    }
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
      return 'limit must be a whole number of characters, one or more';
    }
    const slice = await this.host.cache.read(id, offset, limit);
    if (slice === null) return await this.noCacheEntry(id);
    // The same tail `notes.read` writes when the text goes on: where this piece stops, and how
    // long the whole text is.
    const end = slice.start + slice.length;
    if (end < slice.total)
      return `${slice.text}\n… (${slice.total} characters in all; this stops at character ${end})`;
    return slice.text;
  }

  /** The cache with no id named: what it holds, newest first -- id, chars and the head of the
   *  text, the shape `notes.list` gives its summaries in. A model that wants the entries it lost
   *  track of gets them here instead of guessing numbers. */
  private async listCache(): Promise<string> {
    const ids = (await this.host.cache.ids()).reverse();
    const entries: { id: number; chars: number; head: string }[] = [];
    for (const id of ids) {
      const slice = await this.host.cache.read(id, 0, 200);
      if (slice === null) continue;
      const head = slice.text.replace(/\s+/g, ' ').trim().slice(0, 80);
      entries.push({ id, chars: slice.total, head });
    }
    return asText(entries);
  }

  /** What a model is told when the entry it named is not in the cache: the ids that are, so a
   *  call into an entry it lost track of does not turn into a run of guesses (0, 1, 2, ...). */
  private async noCacheEntry(id: number): Promise<string> {
    const ids = await this.host.cache.ids();
    const held =
      ids.length === 0
        ? 'the cache holds nothing right now'
        : `the entries it holds are ${ids.join(', ')}`;
    return `no cache entry ${id}: it was never added or has already left the cache; ${held}`;
  }

  /** The places `query` is found in one entry, read as literal text or as a pattern -- the same
   *  two readings `notes.search` has, and the same answer shape: `{id, chars, matchCount,
   *  matches}`, with at most MATCHES_PER_ENTRY places kept. `null` when it is not there. */
  private async searchEntry(
    id: number,
    query: string,
    regex: boolean,
  ): Promise<{ id: number; chars: number; matchCount: number; matches: CacheMatch[] } | null> {
    const found = regex
      ? await this.host.cache.search(id, query)
      : await this.host.cache.literal(id, query);
    if (found.length === 0) return null;
    const chars = await this.host.cache.chars(id);
    const shown = found.slice(0, MATCHES_PER_ENTRY);
    return {
      id,
      chars: chars ?? 0,
      matchCount: found.length,
      matches: shown,
      ...(found.length > shown.length ? { more: found.length - shown.length } : {}),
    };
  }

  /** How many of `ids` the other reading of `query` would match -- the hint `notes.search` gives
   *  when the reading the call asked for found nothing. No search is run for the caller. */
  private async otherReading(ids: number[], query: string, regex: boolean): Promise<number> {
    let count = 0;
    for (const id of ids) {
      try {
        const found = regex
          ? await this.host.cache.literal(id, query)
          : await this.host.cache.search(id, query);
        if (found.length > 0) count += 1;
      } catch {
        // A query that is no pattern has no other reading.
      }
    }
    return count;
  }

  async searchCache(args: Record<string, unknown>): Promise<string> {
    const id = args.id;
    const query = args.query;
    const regex = args.regex ?? false;
    if (typeof query !== 'string' || query === '') {
      return 'query is required: the text to look for (query cannot be empty)';
    }
    if (typeof regex !== 'boolean') return 'regex wants true or false';
    if (id !== undefined && id !== null && (typeof id !== 'number' || !Number.isSafeInteger(id))) {
      return 'id must be an integer, the number the cache warning named';
    }
    const held = await this.host.cache.ids();
    if (id !== undefined && id !== null && !held.includes(id)) return await this.noCacheEntry(id);
    const ids = id === undefined || id === null ? held : [id];
    try {
      const hits = [];
      for (const one of ids) {
        const hit = await this.searchEntry(one, query, regex);
        if (hit !== null) hits.push(hit);
      }
      if (hits.length > 0) return asText({ docs: hits.length, hits });

      // Nothing was found the way the call asked for: name the other reading, as `notes.search`
      // does, and run no search for the caller.
      const other = await this.otherReading(ids, query, regex);
      if (other === 0) return asText({ docs: 0, hits: [] });
      return asText({
        docs: 0,
        hits: [],
        warning: regex
          ? `no regular-expression match; as literal text it appears in ${other} entry(ies) -- drop regex:true`
          : `no literal match; as a regular expression it would match ${other} entry(ies) -- pass regex:true to search as a pattern`,
      });
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
}
