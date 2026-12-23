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
/** How much of an answer stays on screen before the rest folds: lines and characters. */
export const RESPONSE_FOLD_LINES = 18;
export const RESPONSE_FOLD_CHARS = 1400;

/** One piece of an answer's outline: a run of prose, or a heading and everything under it. */
export type OutlinePart = { text: string[] } | { section: OutlineSection };
export type OutlineSection = { level: number; heading: string; parts: OutlinePart[] };

/** Markdown parsed into a heading tree. A section holds its body in document order, so prose that
 *  follows a subsection stays where it was written. Headings inside a fence are code, not structure. */
export function outline(source: string): OutlineSection {
  const root: OutlineSection = { level: 0, heading: '', parts: [] };
  const stack: OutlineSection[] = [root];
  let fenced = false;

  for (const line of source.split('\n')) {
    if (/^[ \t]*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(line);

    if (heading === null) {
      const section = stack[stack.length - 1] ?? root;
      const last = section.parts[section.parts.length - 1];
      if (last !== undefined && 'text' in last) last.text.push(line);
      else section.parts.push({ text: [line] });
      continue;
    }

    const level = (heading[1] ?? '#').length;
    while (stack.length > 1 && (stack[stack.length - 1]?.level ?? 0) >= level) stack.pop();
    const section: OutlineSection = { level, heading: (heading[2] ?? '').trim(), parts: [] };
    (stack[stack.length - 1] ?? root).parts.push({ section });
    stack.push(section);
  }
  return root;
}

/** What stays on screen when everything at foldLevel and deeper collapses: each folded section
 *  shrinks to its heading line. */
function visibleSize(
  parts: readonly OutlinePart[],
  foldLevel: number,
): { lines: number; chars: number } {
  let lines = 0;
  let chars = 0;
  for (const part of parts) {
    if ('text' in part) {
      lines += part.text.length;
      chars += part.text.join('\n').length;
      continue;
    }
    const { level, heading, parts: inner } = part.section;
    if (level >= foldLevel) {
      lines += 1;
      chars += heading.length;
    } else {
      const below = visibleSize(inner, foldLevel);
      lines += below.lines + 1;
      chars += below.chars + heading.length;
    }
  }
  return { lines, chars };
}

/** Fold the deepest level first — four, then three, then two, then one — and keep the first level
 *  that brings what remains inside the budget. null means nothing needs folding. */
export function foldLevelFor(parts: readonly OutlinePart[]): number | null {
  const fits = (level: number): boolean => {
    const { lines, chars } = visibleSize(parts, level);
    return lines <= RESPONSE_FOLD_LINES && chars <= RESPONSE_FOLD_CHARS;
  };
  if (fits(Infinity)) return null;
  for (const level of [4, 3, 2, 1]) if (fits(level)) return level;
  return 1;
}

/** Where a headingless answer is trimmed: the opening stays up to the budget and the rest folds. The
 *  cut prefers a line boundary, then a word boundary, and backs out of a fenced code block, so a
 *  block is never split in two. */
export function responseCut(source: string): number {
  const lines = source.split('\n');

  const lineCut =
    lines.length > RESPONSE_FOLD_LINES
      ? lines.slice(0, RESPONSE_FOLD_LINES).join('\n').length + 1
      : source.length;

  const budget = Math.min(source.length, RESPONSE_FOLD_CHARS);
  const newline = source.lastIndexOf('\n', budget);
  const space = source.lastIndexOf(' ', budget);
  const charCut =
    source.length <= RESPONSE_FOLD_CHARS
      ? source.length
      : newline !== -1
        ? newline + 1
        : space !== -1
          ? space + 1
          : budget;

  let cut = Math.min(charCut, lineCut);

  let fenced = false;
  let opened = 0;
  let offset = 0;
  for (const line of lines) {
    if (offset >= cut) break;
    if (/^[ \t]*(```|~~~)/.test(line)) {
      if (!fenced) opened = offset;
      fenced = !fenced;
    }
    offset += line.length + 1;
  }
  if (fenced) cut = opened;
  return Math.max(cut, 0);
}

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
