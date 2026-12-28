// The pure half of the agent page, kept out of React so it can be read and tested on its own: how an
// answer is assembled out of deltas, and what the page knows about one agent. Nothing here touches an
// element, a timer or the network - the page only draws what these return.

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export type ToolCall = {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
};

export type TokenUsage = {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
};

/** One line of a transcript, in the fields this package writes. */
export type Message = {
  role: Role;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  log?: string;
  usage?: TokenUsage;
  at?: string;
  took_ms?: number;
  finish_reason?: string | null;
};

export type AgentPhase = 'idle' | 'generating' | 'tool' | 'stopping';

/** One row of the agent switch: who is there to look at, and what each one is doing. */
export type AgentRow = {
  name: string;
  topic: string;
  parent: string | null;
  state: AgentPhase;
  children: number;
  icon?: string;
};

export type UsageSummary = {
  model_calls?: number;
  reported_calls?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
};

/** What `agent.status` answers. */
export type AgentStatus = {
  state: AgentPhase;
  queued: Message[];
  usage: UsageSummary;
  stream: { id: string; messageId: string | null; seq: number } | null;
};

/** One question the model is waiting on. */
export type AskQuestion = {
  id: string;
  title?: string;
  content?: string;
  selections?: string[];
  input?: 'button' | 'text';
  default?: string;
  timeout_seconds?: number;
  /** The instant the wait runs out, as the node announced it (an ISO string), or null. */
  deadline?: string | null;
};

/** What the tool result of an `ask_user` call says happened to the question. The question is still
 *  waiting when there is no result yet; a timeout is the tool's own JSON word on it. */
export type AskOutcome =
  | { state: 'waiting' }
  | { state: 'answered'; answer: string }
  | { state: 'cancelled'; answer: string }
  | { state: 'failed'; answer: string }
  | { state: 'timedOut'; used: string | null };

/** Read a question's result the way the card draws it: answered, cancelled, timed out or failed. */
export function askOutcome(result: string | null | undefined): AskOutcome {
  if (result === null || result === undefined) return { state: 'waiting' };
  const text = String(result);
  if (text === 'cancelled by user') return { state: 'cancelled', answer: text };
  if (/^user (chose|answered):/.test(text)) return { state: 'answered', answer: text };
  try {
    const value = JSON.parse(text) as {
      answered?: unknown;
      reason?: unknown;
      answer?: unknown;
    } | null;
    if (
      value !== null &&
      typeof value === 'object' &&
      value.answered === false &&
      value.reason === 'timeout'
    ) {
      return {
        state: 'timedOut',
        used: typeof value.answer === 'string' ? value.answer : null,
      };
    }
  } catch {
    // Not JSON: a plain sentence from the tool is a failure to report as it was written.
  }
  return { state: 'failed', answer: text };
}

/** Where a stream has got to: its id, the line it becomes, and the seq of the last delta taken. */
export type StreamState = { id: string; messageId: string | null; seq: number };

/** What one delta carries; only what just arrived, never the line so far. */
export type Delta = {
  id?: string;
  seq?: number;
  content?: string;
  reasoning_content?: string;
  tool_calls?: { index?: number; id?: string; name?: string; arguments?: string }[];
  role?: Role;
};

/** An empty draft line for a stream that just started. */
export function draft(role?: unknown): Message {
  return {
    role: typeof role === 'string' && role !== '' ? (role as Role) : 'assistant',
    content: '',
  };
}

/** Where a `stream_start` says the stream is. */
export function startOf(value: unknown): StreamState {
  const raw = (value ?? {}) as { id?: unknown; messageId?: unknown; seq?: unknown };
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    messageId: typeof raw.messageId === 'string' ? raw.messageId : null,
    seq: Number.isInteger(raw.seq) ? Number(raw.seq) : 0,
  };
}

/** One delta added to the draft. A new message comes back: what was drawn is never mutated. */
export function applyDelta(message: Message | null, delta: Delta): Message {
  const out: Message = { ...(message ?? draft('assistant')) };
  if (typeof delta.content === 'string' && delta.content !== '') {
    out.content = (typeof out.content === 'string' ? out.content : '') + delta.content;
  }
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
    out.reasoning_content = (out.reasoning_content ?? '') + delta.reasoning_content;
  }
  const parts = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
  if (parts.length > 0) {
    const calls = (Array.isArray(out.tool_calls) ? out.tool_calls : []).map((call) => ({
      ...call,
      function: { ...call.function },
    }));
    for (const part of parts) {
      const at = Number.isInteger(part?.index) && Number(part.index) >= 0 ? Number(part.index) : 0;
      const call = calls[at] ?? {
        id: '',
        type: 'function' as const,
        function: { name: '', arguments: '' },
      };
      if (typeof part?.id === 'string' && part.id !== '') call.id = part.id;
      if (typeof part?.name === 'string' && part.name !== '') call.function.name = part.name;
      if (typeof part?.arguments === 'string' && part.arguments !== '') {
        call.function.arguments += part.arguments;
      }
      calls[at] = call;
    }
    out.tool_calls = calls;
  }
  return out;
}

/** What one delta does to a reader: `apply` is false when it is not the one that follows, which is
 *  the whole signal this protocol has - the reader then asks the node for the line instead. */
export function accept(
  state: StreamState | null | undefined,
  delta: Delta,
): { state: StreamState | null; apply: boolean; gap: boolean } {
  if (state === null || state === undefined) return { state: null, apply: false, gap: true };
  if (typeof delta?.id !== 'string' || delta.id !== state.id) {
    return { state, apply: false, gap: true };
  }
  const seq = Number(delta.seq);
  if (!Number.isInteger(seq) || seq !== state.seq + 1) {
    return { state, apply: false, gap: true };
  }
  return { state: { ...state, seq }, apply: true, gap: false };
}

/** `1234` -> `1.2k`: the compact shape the footer shows for token counts. */
export function compactTokens(count: number): string {
  if (!Number.isFinite(count)) return '—';
  const rounded = Math.max(0, Math.trunc(count));
  if (rounded < 1000) return String(rounded);
  const units: [number, string][] = [
    [1_000_000_000, 'b'],
    [1_000_000, 'm'],
    [1_000, 'k'],
  ];
  for (let at = 0; at < units.length; at += 1) {
    const [size, suffix] = units[at] ?? [1, ''];
    if (rounded < size) continue;
    const scaled = rounded / size;
    const shown = scaled >= 10 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
    // Rounding up to the next unit (999_999 k -> 1000k) reads as the larger one: 1m, not 1000k.
    if (shown >= 1000 && at > 0) {
      const [bigSize, bigSuffix] = units[at - 1] ?? [1, ''];
      const big = rounded / bigSize;
      return `${big >= 10 ? Math.round(big) : Math.round(big * 10) / 10}${bigSuffix}`;
    }
    return `${shown}${suffix}`;
  }
  return String(rounded);
}

/** The rail's order: the main agent first, then every sub-agent by name. */
export function railOrder(rows: readonly AgentRow[]): AgentRow[] {
  const main = rows.filter((row) => row.parent === null || row.parent === '');
  const rest = rows.filter((row) => !(row.parent === null || row.parent === ''));
  return [...main, ...rest];
}

/** How many quick taps on an agent tab open the settings panel. Settings are owner-level controls,
 *  so the page has no button for them: the way in is this gesture. */
export const SETTINGS_TAPS = 10;
/** How long a gesture may take, from its first tap to the one that opens the panel: it is the one
 *  clock the count runs on, so a tap that lands after it starts a gesture of its own, and taps
 *  minutes apart cannot add up to a panel nobody asked for. */
export const SETTINGS_GESTURE_MS = 3_000;

/** What one gesture has counted so far: its taps and when its first one landed (0 for none yet). */
export type Taps = { readonly count: number; readonly since: number };

/** One tap at `now`: the taps it makes in a row, and whether that tap is the one that opens the
 *  settings. A tap more than `SETTINGS_GESTURE_MS` after the first of the gesture starts a count
 *  of its own; the tap that opens the panel leaves nothing behind, so the next gesture starts
 *  from one again. */
export function tap(taps: Taps, now: number): { taps: Taps; open: boolean } {
  const live = taps.count > 0 && now - taps.since <= SETTINGS_GESTURE_MS;
  const count = live ? taps.count + 1 : 1;
  if (count >= SETTINGS_TAPS) return { taps: { count: 0, since: 0 }, open: true };
  return { taps: { count, since: live ? taps.since : now }, open: false };
}

/** The groups the settings panel draws its rows under, in the order they appear. */
export const SETTING_SECTIONS = ['limits', 'compression', 'cache', 'notices', 'tools'] as const;
export type SettingSection = (typeof SETTING_SECTIONS)[number];

/** One row of the settings panel: what the node calls the field, how it is drawn (a number with its
 *  range, a text for a notice, a switch), and the group it sits under. */
export type SettingField = {
  readonly name: string;
  readonly kind: 'number' | 'switch' | 'text';
  readonly section: SettingSection;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
};

/** Every setting the node takes, in the order the panel draws them; the ranges are the ones
 *  `src/settings.ts` validates. `tests/ui-model.test.ts` holds this table to `SETTINGS_NAMES`, so a
 *  setting the node accepts is never one the panel leaves out. */
export const SETTING_FIELDS: readonly SettingField[] = [
  { name: 'maxAgents', kind: 'number', section: 'limits', min: 1, max: 64, step: 1 },
  {
    name: 'maxInputLengthPerTurn',
    kind: 'number',
    section: 'limits',
    min: 256,
    max: 1_000_000,
    step: 1,
  },
  { name: 'max_steps', kind: 'number', section: 'limits', min: 0, max: 10_000, step: 1 },
  {
    name: 'maxCompletionTokens',
    kind: 'number',
    section: 'limits',
    min: 0,
    max: 1_000_000,
    step: 1,
  },
  {
    name: 'compressionThreshold',
    kind: 'number',
    section: 'compression',
    min: 0,
    max: 1_000_000,
    step: 1,
  },
  {
    name: 'compressionOverflow',
    kind: 'number',
    section: 'compression',
    min: 0,
    max: 262_144,
    step: 1,
  },
  {
    name: 'compressionTokens',
    kind: 'number',
    section: 'compression',
    min: 256,
    max: 262_144,
    step: 1,
  },
  { name: 'cacheSize', kind: 'number', section: 'cache', min: 1, max: 10_000, step: 1 },
  {
    name: 'cachePageSize',
    kind: 'number',
    section: 'cache',
    min: 256,
    max: 1_000_000,
    step: 1,
  },
  { name: 'compressionNotice', kind: 'text', section: 'notices' },
  { name: 'continueNotice', kind: 'text', section: 'notices' },
  { name: 'allowSpawn', kind: 'switch', section: 'tools' },
  { name: 'allowAskUser', kind: 'switch', section: 'tools' },
  { name: 'allowSearchCache', kind: 'switch', section: 'tools' },
  { name: 'radicalForget', kind: 'switch', section: 'tools' },
  { name: 'addMetaInfo', kind: 'switch', section: 'tools' },
  { name: 'allow_node', kind: 'switch', section: 'tools' },
];

/** The fields a sub-agent's page does not draw: the sub-agent cap and the two switches it cannot
 *  have (a sub-agent never starts one of its own, and there is nobody there to ask). */
export const SUBAGENT_HIDDEN: readonly string[] = ['maxAgents', 'allowSpawn', 'allowAskUser'];
