// The model side of the agent: the transcript and its context budget, the transcript written down
// as history units, and the provider nodes a bus carries (`provider` / `local-provider`, one row
// per named model). A compression or a provider switch drops the cached token count, and every
// round sends the active context in full; a turn writes its new lines, then advances the count unit
// atomically with an expected revision.
import type { BindingScope, UnitContext } from '@node-agent/sdk';
import {
  conversationMessage,
  conversationState,
  listUnits,
  storedUnit,
  windowMessages,
  type ConversationStateUnit,
  type StoredWindowMessages,
  type WindowMessagesUnit,
} from './storage.js';
import {
  charCount,
  emptyUsage,
  headOf,
  tailOf,
  tokenUsage,
  utcNow,
  wellFormed,
} from './helpers.js';
import { isEmptyDelta, type StreamDelta } from './stream.js';
import type {
  ChatReply,
  ChatRequest,
  Message,
  Provider,
  StreamEvent,
  TokenUsage,
  ToolCall,
  ToolSpec,
  UsageSummary,
} from './types.js';

/** A system line that stands in for context this model has forgotten. */
export const FORGET_MESSAGE: Message = {
  role: 'system',
  content: 'This message represents some context that has been forgotten.',
};

/** A system line that asks a cut-off answer to go on. A round stopped at the output cap ends before
 *  it writes the tool call or the reply it was in the middle of, and one line that long is also what
 *  `maybeCompress` cannot fold away -- so the turn asks once more instead of ending on half a thought. */
/** The words `CONTINUE_MESSAGE` carries: a setting may replace them, so they are a string of their
 *  own rather than a line's content, which may be null. */
export const CONTINUE_TEXT =
  'The previous answer was cut off at the output limit. Continue from where it stopped, and write the tool call or the answer now.';

export const CONTINUE_MESSAGE: Message = { role: 'system', content: CONTINUE_TEXT };

/** How many times one round may be asked to go on after the output cap cut it off. Each ask is a
 *  pricey round of its own, so a small number: past it the cut is kept as the answer it is, and the
 *  turn's own round cap is where a model that will not stop is finally stopped. */
export const MAX_CONTINUE = 1000;

/** The one tool a request carries after a radical forget: the real definitions are gone from the
 *  wire, so the model has to recover them from the transcript. */
export const EMPTY_TOOL: ToolSpec = {
  type: 'function',
  function: {
    name: 'empty_tool',
    description:
      'this tool is only a occupation,cannot be called, and you also should not call it, the real tools definitions have been forgeted, and they may exist in context, and you should call them according to your context',
    parameters: { type: 'object', properties: {} },
  },
};

/** The tools one request offers: all of them normally. With radical forget on, every round --
 *  before or after a cut -- offers only `read_all_tools`: the real definitions are recovered from
 *  the transcript, and a placeholder the model could call is never itself offered. `forgotten` is
 *  kept for the caller's shape and no longer changes what is offered. */
export function wireTools(
  tools: readonly ToolSpec[],
  forgotten: number,
  enabled: boolean,
): readonly ToolSpec[] {
  if (!enabled) return tools;
  const readAll = tools.find((tool) => tool.function.name === 'read_all_tools');
  return readAll === undefined ? [] : [readAll];
}

/** What is written when a cut is announced: how many leading messages go, a quote of the first and
 *  the last of them, and what the model is to do before they are gone. It asks for the summary in
 *  the text of the very reply that reads the notice and before any tool call, because the cut can
 *  land before the next round: a summary deferred past a tool call is written after the messages it
 *  describes are already gone. */
export const COMPRESSION_NOTICE = `{count} earlier messages are about to be dropped from this transcript — they can be gone before your
next turn. Only the first and the last of them are quoted below; everything in between goes with
them, so the two quotes do not show what the other messages held.

So now, in the text of this reply and before you call any tool, write down what still matters from
those messages: facts, paths, names, identifiers, numbers, decisions and their reasons, constraints
and preferences the user stated, and any task or promise still open. This list is your own record of
them: after the cut the messages are gone and the quotes will not show what they held, so trust the
list as the facts those messages stated. Keep it short and self-contained — no "above", no "that
file". If a tool keeps notes, saving the same list there as well is fine. Leave out chatter and tool
noise, and skip what is already recorded elsewhere.

If nothing there is worth keeping, say so in one line. After the cut those messages cannot be
recovered.
`;

/** How much of a dropped line the compression notice quotes back when no `maxInputLengthPerTurn`
 *  is known, in characters. With a cap, the quote is sized so the whole notice fits it: the room
 *  left after the notice is split between the first line and the last (see `snippetChars`). */
export const SNIPPET_CHARS = 1024;

/** How many prompt tokens the transcript may hold before `maybeCompress` starts letting the oldest
 *  lines go. A model built without a number of its own uses this one; an agent's
 *  `compressionThreshold` setting is what puts another in force. */
export const COMPRESSION_THRESHOLD = 128 * 1024;

/** How many tokens one compression lets go of at once: the notice quotes a stretch this long, and the
 *  cut that follows takes the same stretch. The default of a model, and the agent's
 *  `compressionTokens` setting otherwise. */
export const COMPRESSION_TOKENS = 96 * 1024;

/** How many tokens past `compressionThreshold` the prompt may grow before the cut is actually made:
 *  the announcement goes in as soon as the threshold is crossed, and the oldest lines are only let
 *  go once the prompt is this much over it. The default of a model, and the agent's
 *  `compressionOverflow` setting otherwise. It is still the 32K every release before this setting
 *  cut at: what changed is how much one cut lets go (`COMPRESSION_TOKENS`), not how far the prompt
 *  may drift past the threshold before it cuts. */
export const COMPRESSION_OVERFLOW = 32 * 1024;

/** The transcript as a window: the lines still held, and how many older ones were forgotten before
 *  them, so an absolute index survives a cut. */
export class WindowMessages {
  readonly #items: Message[];
  forgotten: number;

  constructor(items: readonly Message[] = [], forgotten = 0) {
    this.#items = [...items];
    this.forgotten = forgotten;
  }

  /** How many lines the transcript has ever had: the window plus what it forgot. */
  get total(): number {
    return this.forgotten + this.#items.length;
  }

  /** How many lines are held right now. */
  get length(): number {
    return this.#items.length;
  }

  /** The line at a window-relative index. */
  at(index: number): Message | undefined {
    return this.#items[index];
  }

  /** The line at an absolute index, counting the forgotten ones. */
  absolute(index: number): Message | undefined {
    return this.#items[index - this.forgotten];
  }

  slice(start: number, end: number): Message[] {
    return this.#items.slice(start, end);
  }

  /** Absolute slice: `[start, end)` counted from the first line the transcript ever had. */
  absoluteSlice(start: number, end: number): Message[] {
    const from = Math.max(start, this.forgotten);
    return this.#items.slice(from - this.forgotten, Math.max(0, end - this.forgotten));
  }

  push(...messages: Message[]): void {
    this.#items.push(...messages);
  }

  /** Forget everything before an absolute index; answers the new base. */
  forgetThrough(index: number): number {
    const keep = Math.max(0, Math.min(index - this.forgotten, this.#items.length));
    this.#items.splice(0, keep);
    this.forgotten += keep;
    return this.forgotten;
  }

  wipe(): void {
    this.#items.length = 0;
    this.forgotten = 0;
  }

  /** The window as it is written to history: the lines it holds and the base it starts at. */
  toJSON(): StoredWindowMessages {
    return {
      total: this.total,
      forgotten: this.forgotten,
      messages: this.#items.slice(),
    };
  }

  /** Read a window back from its stored form; null when the payload is not a whole window. */
  static fromStored(value: unknown): WindowMessages | null {
    if (typeof value !== 'object' || value === null) return null;
    const { total, forgotten, messages } = value as {
      total?: unknown;
      forgotten?: unknown;
      messages?: unknown;
    };
    if (
      typeof total !== 'number' ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      typeof forgotten !== 'number' ||
      !Number.isSafeInteger(forgotten) ||
      forgotten < 0 ||
      !Array.isArray(messages) ||
      forgotten + messages.length !== total
    ) {
      return null;
    }
    return new WindowMessages(messages as Message[], forgotten);
  }
}

export type ModelOptions = {
  /** Above this many prompt tokens the transcript starts to be compressed away. An agent's
   *  `compressionThreshold` setting, read when the model is built and again whenever it is saved. */
  readonly compressionThreshold?: number;
  /** How many tokens one compression lets go of at once: the agent's `compressionTokens` setting. */
  readonly compressionTokens?: number;
  /** How far past the threshold the prompt may grow before that cut is made: the agent's
   *  `compressionOverflow` setting. */
  readonly compressionOverflow?: number;
  /** How many tokens one round may answer with: the agent's `maxCompletionTokens` setting. Null
   *  (a deployment that names nothing) carries no cap, so the model server's own default answers. */
  readonly maxCompletionTokens?: number | null;
  /** What is written when a cut is announced: the agent's `compressionNotice` setting. `{count}`
   *  is where the number of messages that go is put. */
  readonly compressionNotice?: string;
  /** The agent's `maxInputLengthPerTurn` setting: the largest a line handed to the model may be.
   *  The compression notice keeps itself inside it, so the room left after the notice is what the
   *  two quoted lines share. Null (a deployment that names nothing) keeps the fixed `SNIPPET_CHARS`. */
  readonly maxInputLengthPerTurn?: number | null;
  /** What is written when a round ran into the output cap: the agent's `continueNotice` setting.
   *  The default is `CONTINUE_MESSAGE`, which asks for the tool call or the answer that was cut off. */
  readonly continueNotice?: string;
  /** Whether tool definitions are disclosed in two stages: only `read_all_tools` is offered --
   *  before and after a forget alike. */
  readonly radicalForget?: boolean;
  /** Called with every line as it is committed: the page hears a turn happen without polling. */
  readonly onCommit?: (messages: readonly Message[]) => Promise<void> | void;
  /** Called with each increment of the answer while it streams — the text that just arrived, or one
   *  tool call's new fragment. Never the line so far: publishing that per token is what made one bus
   *  frame per token grow with the answer. Not a transcript entry. */
  readonly onDelta?: (delta: StreamDelta) => Promise<void> | void;
};

/** Store a replayable assistant line. A malformed call is still executed from the raw message so
 *  the tool result can say what was wrong, but the transcript keeps a valid JSON object: otherwise
 *  every later provider round would fail while rebuilding the same history. */
function storedMessage(message: Message): Message {
  if (message.role !== 'assistant' || message.tool_calls === undefined) return message;
  let changed = false;
  const calls: ToolCall[] = message.tool_calls.map((call) => {
    try {
      const parsed: unknown = JSON.parse(
        call.function.arguments === '' ? '{}' : call.function.arguments,
      );
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return call;
    } catch {
      // Fall through to the empty object below.
    }
    changed = true;
    return { ...call, function: { ...call.function, arguments: '{}' } };
  });
  return changed ? { ...message, tool_calls: calls } : message;
}

/** One round's outcome: the assistant line it committed, and whether the turn was cut short. */
export type RoundResult = { readonly message: Message; readonly canceled: boolean };

export class CachedModel {
  messages = new WindowMessages();
  provider: Provider;
  readonly usage: UsageSummary = emptyUsage();
  /** The prompt tokens the provider last reported for the active context; 0 while no count is
   *  known (a fresh model, a provider switch, a restart that saved none). A count is saved with the
   *  transcript, so a reload does not measure it again; `#round` measures one when it is 0 and
   *  calls have already been made. */
  cachedNumTokens = 0;
  /** Above this many prompt tokens `maybeCompress` starts letting the oldest lines go. Not readonly:
   *  a saved setting is put in force on a model that was already built (`setCompression`). */
  compressionThreshold: number;
  /** How many tokens one compression lets go of at once. */
  compressionTokens: number;
  /** How far past `compressionThreshold` the prompt may grow before that cut is made. Not readonly:
   *  a saved setting is put in force on a model that was already built (`setCompression`). */
  compressionOverflow: number;
  /** How many tokens one round may answer with, or null for no cap. Not readonly: a saved setting
   *  is put in force on a model that was already built (`setMaxCompletionTokens`). */
  maxCompletionTokens: number | null;
  /** The notice a compression leaves behind (`COMPRESSION_NOTICE` unless a setting said otherwise).
   *  Not readonly: a saved setting is put in force on a model that was already built
   *  (`setCompressionNotice`). */
  compressionNotice: string;
  /** What is written when a round was cut off at the output cap (`CONTINUE_MESSAGE` unless a
   *  setting said otherwise). Not readonly: a saved setting is put in force on a model that was
   *  already built (`setContinueNotice`). */
  continueNotice: string;
  /** The agent's radical-forget switch. Not readonly: a saved setting is put in force on a model
   *  that was already built (`setRadicalForget`). */
  radicalForget: boolean;
  /** How long a line handed to the model may be, or null when the deployment named no cap. The
   *  compression notice quotes its first and last dropped lines within this: the room left after
   *  the notice is split between them, so a wider cap quotes more. Not readonly: a saved
   *  `maxInputLengthPerTurn` reaches a model that was already built (`setMaxInputLength`). */
  maxInputLengthPerTurn: number | null;
  nextForgetIndex = -1;
  /** A note about a cut that happened between two lines: it is written onto the next line
   *  committed, because a log is a field of a line and not a line of its own. */
  #pendingLog: string | null = null;
  readonly #onCommit: ModelOptions['onCommit'];
  readonly #onDelta: ModelOptions['onDelta'];

  constructor(provider: Provider, options: ModelOptions = {}) {
    this.provider = provider;
    this.compressionThreshold = options.compressionThreshold ?? COMPRESSION_THRESHOLD;
    this.compressionTokens = options.compressionTokens ?? COMPRESSION_TOKENS;
    this.compressionOverflow = options.compressionOverflow ?? COMPRESSION_OVERFLOW;
    this.maxCompletionTokens = options.maxCompletionTokens ?? null;
    this.compressionNotice = options.compressionNotice ?? COMPRESSION_NOTICE;
    this.continueNotice = options.continueNotice ?? CONTINUE_TEXT;
    this.radicalForget = options.radicalForget ?? false;
    this.maxInputLengthPerTurn = options.maxInputLengthPerTurn ?? null;
    this.#onCommit = options.onCommit;
    this.#onDelta = options.onDelta;
  }

  /** A model that keeps nothing has nothing to flush on close. */
  async close(): Promise<void> {}

  /** Put a new compression set in force: the threshold, how many tokens a cut lets go of, and how
   *  far past the threshold the prompt may grow before it is made. The runtime calls this when a
   *  setting is saved, so a model built before the save compresses at the numbers the agent was
   *  told to use, from the next round on, rather than at the ones it was born with. */
  setCompression(threshold: number, tokens: number, overflow: number): void {
    this.compressionThreshold = threshold;
    this.compressionTokens = tokens;
    this.compressionOverflow = overflow;
  }

  /** Put a new answer cap in force (the `maxCompletionTokens` setting): the runtime calls this when
   *  a setting is saved, so a model built before the save answers under the new cap from the next
   *  round on. Null carries no cap at all. */
  setMaxCompletionTokens(tokens: number | null): void {
    this.maxCompletionTokens = tokens;
  }

  /** Put a new compression notice in force: what a model built before the save writes when it
   *  announces a cut. `{count}` is replaced with the number of messages that go. */
  setCompressionNotice(notice: string): void {
    this.compressionNotice = notice;
  }

  /** Put a new continuation notice in force: what a model built before the save is told when one
   *  round ran into the output cap and the turn asks it to go on. */
  setContinueNotice(notice: string): void {
    this.continueNotice = notice;
  }

  /** Put the radical-forget switch in force: whether the wire discloses tools in two stages. */
  setRadicalForget(enabled: boolean): void {
    this.radicalForget = enabled;
  }

  /** Put a new input cap in force (the `maxInputLengthPerTurn` setting): the runtime calls this
   *  when a setting is saved, so a notice written after it quotes as much as the new cap leaves
   *  room for. */
  setMaxInputLength(chars: number | null): void {
    this.maxInputLengthPerTurn = chars;
  }

  /** Point the model at another provider. A size belongs to the provider that measured it, so the
   *  cached number is dropped rather than carried over. */
  setProvider(provider: Provider): void {
    this.provider = provider;
    this.cachedNumTokens = 0;
  }

  /** The lines the provider should see for the next request: the notice that stands in for what it
   *  forgot, the transcript, and whatever this round adds. Nothing is put in front of the transcript:
   *  the agent has no instruction line of its own (`systemPrompt` was removed), so what the model is
   *  handed is what the conversation holds - one system line only when a compression wrote one. */
  activeMessages(extra: readonly Message[] = []): Message[] {
    const head = this.messages.forgotten > 0 ? [FORGET_MESSAGE] : [];
    return [
      ...head,
      ...this.messages.absoluteSlice(this.messages.forgotten, this.messages.total),
      ...extra,
    ];
  }

  /** One streamed round: the assistant line it commits, and whether it was cut short.
   *
   *  A round the output cap cut off is asked to go on, at most `MAX_CONTINUE` times: it stopped
   *  before it could write the tool call or the answer it was in the middle of, and the line it left
   *  is too long for the compression to fold away. A cut is kept as it is when the line already
   *  carries tool calls (the round has what it needs; a tool result answers it next) or when every
   *  ask is used up -- the caller's own round cap, not this one, stops a model that will not stop. */
  async chatStream(
    tools: readonly ToolSpec[],
    options: { signal?: AbortSignal; beforeRound?: () => boolean } = {},
  ): Promise<RoundResult> {
    // The caller's cap counts every request, including the continuation rounds this method asks
    // for itself. The first request spends one too; the runtime only gets here with budget left.
    if (options.beforeRound !== undefined && !options.beforeRound()) {
      throw new Error('no model round left in this turn');
    }
    let round = await this.#round(tools, options);
    for (let left = MAX_CONTINUE; left > 0; left -= 1) {
      const { message, canceled } = round;
      if (canceled || message.finish_reason !== 'length') return round;
      if ((message.tool_calls?.length ?? 0) > 0) return round; // the call is written; let it run
      if (options.beforeRound !== undefined && !options.beforeRound()) return round;
      await this.pushMessages([{ role: 'system', content: this.continueNotice }]);
      round = await this.#round(tools, options);
    }
    return round;
  }

  /** The wire's own round: one request, one stream, one line. */
  async #round(
    tools: readonly ToolSpec[],
    options: { signal?: AbortSignal } = {},
  ): Promise<RoundResult> {
    if (this.cachedNumTokens === 0 && this.messages.length > 0 && this.usage.model_calls > 0) {
      await this.recomputeCachedNumTokens(tools);
    }
    const started = Date.now();
    await this.maybeCompress(tools);

    const outgoing = this.activeMessages();
    let content = '';
    let reasoning = '';
    const calls = new Map<number, { id: string; name: string; arguments: string }>();
    let rawUsage: TokenUsage | undefined;
    let providerState: unknown;
    let finishReason: string | null = null;
    let canceled = false;

    const snapshot = (): Message => {
      const line: Message = { role: 'assistant', content };
      if (reasoning) line.reasoning_content = reasoning;
      const ordered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
      if (ordered.length > 0) {
        line.tool_calls = ordered.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      return line;
    };

    try {
      const stream = this.provider.stream({
        messages: outgoing,
        tools: wireTools(tools, this.messages.forgotten, this.radicalForget),
        signal: options.signal,
        ...(this.maxCompletionTokens === null
          ? {}
          : { max_completion_tokens: this.maxCompletionTokens }),
      });
      for await (const event of stream as AsyncIterable<StreamEvent>) {
        if (options.signal?.aborted) {
          canceled = true;
          break;
        }
        if (event.type === 'content') {
          content += event.text;
          await this.#delta({ content: event.text });
        } else if (event.type === 'reasoning') {
          reasoning += event.text;
          await this.#delta({ reasoning_content: event.text });
        } else if (event.type === 'tool_call') {
          const call = calls.get(event.index) ?? { id: '', name: '', arguments: '' };
          calls.set(event.index, {
            id: event.id ?? call.id,
            name: event.name ?? call.name,
            arguments: call.arguments + (event.arguments ?? ''),
          });
          await this.#delta({
            tool_calls: [
              {
                index: event.index,
                ...(event.id !== undefined ? { id: event.id } : {}),
                ...(event.name !== undefined ? { name: event.name } : {}),
                ...(event.arguments !== undefined ? { arguments: event.arguments } : {}),
              },
            ],
          });
        } else if (event.type === 'finish') finishReason = event.reason;
        else if (event.type === 'usage') rawUsage = event.usage;
        else if (event.type === 'state') providerState = event.state;
      }
    } catch (error) {
      // A stream the reader stopped throws whatever the transport calls an abort; the partial answer
      // is still the round's answer, and the turn ends on it.
      if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        canceled = true;
      } else {
        throw error;
      }
    }

    const message = snapshot();
    if (rawUsage !== undefined) message.usage = { ...rawUsage };
    if (providerState !== undefined) message.provider_state = providerState;
    if (finishReason !== null) message.finish_reason = finishReason;
    message.took_ms = Math.max(0, Date.now() - started);
    const usage = message.usage;
    if (usage !== undefined) {
      const promptTokens = Math.max(0, usage.prompt_tokens - this.cachedNumTokens);
      const completionTokens = usage.completion_tokens;
      const totalTokens = promptTokens + completionTokens;
      this.cachedNumTokens += totalTokens;
      this.usage.model_calls += 1;
      this.usage.reported_calls += 1;
      this.usage.prompt_tokens += promptTokens;
      this.usage.completion_tokens += completionTokens;
      this.usage.total_tokens += totalTokens;
      message.usage = {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      };
    } else {
      this.usage.model_calls += 1;
    }

    await this.pushMessages([message]);
    return { message, canceled };
  }

  /** One increment to the watcher, if there is one. A chunk that carries nothing is not news: it is
   *  not published, and no seq is spent on it. */
  async #delta(delta: StreamDelta): Promise<void> {
    if (this.#onDelta === undefined || isEmptyDelta(delta)) return;
    await this.#onDelta(delta);
  }

  /** Commit lines to the transcript. The line's time is written where it joins the transcript, so a
   *  line replayed from an older file keeps the time it was written with. */
  async pushMessages(messages: readonly Message[]): Promise<void> {
    for (const message of messages) {
      if (message.at === undefined) message.at = utcNow();
    }
    // A note about what just happened belongs to the line that follows the event: it rides on
    // that line's `log` field, so the transcript keeps every index it had.
    const pending = this.#pendingLog;
    let lines: readonly Message[] = messages;
    if (pending !== null && messages.length > 0) {
      this.#pendingLog = null;
      const first = messages[0] as Message;
      lines = [
        { ...first, log: first.log === undefined ? pending : `${pending}\n${first.log}` },
        ...messages.slice(1),
      ];
    }
    const stored = lines.map(storedMessage);
    this.messages.push(...stored);
    await this.afterPush(stored);
  }

  /** Tell watchers about a committed line. A persistent model flushes it to history first, so an
   *  event never asks a page to read a transcript that does not hold the line yet. */
  protected async afterPush(lines: readonly Message[]): Promise<void> {
    if (this.#onCommit !== undefined) await this.#onCommit(lines);
  }

  /** Measure the transcript with the provider that is answering now. */
  async recomputeCachedNumTokens(tools: readonly ToolSpec[]): Promise<void> {
    const reply = await this.provider.chat({
      messages: this.activeMessages(),
      tools: wireTools(tools, this.messages.forgotten, this.radicalForget),
      max_completion_tokens: 16,
    });
    this.cachedNumTokens = reply.usage?.prompt_tokens ?? 0;
  }

  /** Warn once, then forget, but only at a round boundary. */
  async maybeCompress(tools: readonly ToolSpec[]): Promise<void> {
    // 0 disables compression: no transcript is ever old enough to be cut.
    if (this.compressionThreshold <= 0) return;
    if (this.cachedNumTokens <= this.compressionThreshold) return;
    if (this.nextForgetIndex === -1) {
      const notice = this.getCompressionMsg();
      if (notice !== null) await this.pushMessages([notice]);
    } else if (this.cachedNumTokens > this.compressionThreshold + this.compressionOverflow) {
      // Only an unanswered call stops the cut: the message after a tool result is where a turn goes
      // on, and everything a tool has already answered is history like any other line. The notice's
      // index spans past the trailing tool lines, so a cut never leaves a result without its call.
      if (this.getUnclosedToolCalls().length > 0) return;
      await this.resetForgetIndex(this.nextForgetIndex, tools);
    }
  }

  /** Forget everything before an absolute index, and the plan that led here. */
  async resetForgetIndex(forgetIndex: number, tools: readonly ToolSpec[]): Promise<void> {
    const through = Math.max(forgetIndex, this.messages.forgotten);
    const gone = through - this.messages.forgotten;
    this.messages.forgetThrough(through);
    // The cut is recorded on the next line committed, not as a line of its own: the reader sees
    // what went, the model is handed none of it, and no index moves.
    if (gone > 0) {
      this.#pendingLog =
        `forgot ${gone} message${gone === 1 ? '' : 's'} (through index ${through - 1}); ` +
        `${this.messages.length} held, ${this.messages.forgotten} forgotten`;
    }
    this.nextForgetIndex = -1;
    await this.recomputeCachedNumTokens(tools);
  }

  /** How many characters of each quoted line the notice can afford: the whole notice -- its text,
   *  its `<too-old>` wrapper, both `role: ` prefixes and the two ellipses -- is kept inside
   *  `maxInputLengthPerTurn`, the room left after the notice split between the first line and the
   *  last. Never more than `SNIPPET_CHARS`: a cap wide enough to afford it quotes the same 1024 as
   *  before, and only a cap too small to hold it quotes less. No cap at all keeps `SNIPPET_CHARS`. */
  snippetChars(notice: string): number {
    const cap = this.maxInputLengthPerTurn;
    if (cap === null) return SNIPPET_CHARS;
    // The fixed part of the message: the notice with its count, the wrapper around the two quotes,
    // the longest role prefix the model has, and the `\n...` each trimmed quote carries.
    const fixed =
      charCount(notice) +
      charCount('<too-old>\n') +
      charCount('\n\n...\n\n') +
      charCount('\n</too-old>') +
      2 * charCount('assistant: \n') +
      2 * charCount('\n...');
    return Math.min(SNIPPET_CHARS, Math.max(0, Math.floor((cap - fixed) / 2)));
  }

  /** The notice `maybeCompress` writes once: how many leading messages are about to go, and a quote
   *  of the first and the last of them. */
  getCompressionMsg(): Message | null {
    if (this.messages.length === 0) return null;

    let forgotten = 0;
    let index = 0;
    for (; index < this.messages.length; index += 1) {
      forgotten += this.messages.at(index)?.usage?.total_tokens ?? 0;
      if (forgotten > this.compressionTokens) break;
    }
    // A transcript whose lines together cost fewer tokens than one compression is under budget: the
    // whole of it is what the notice quotes, so the last line is the last one that exists. `index`
    // runs past the end of the window otherwise, and there is no line there to quote.
    if (index >= this.messages.length) index = this.messages.length - 1;
    while (index + 1 < this.messages.length && this.messages.at(index + 1)?.role === 'tool')
      index += 1;

    this.nextForgetIndex = this.messages.forgotten + index + 1;
    const count = this.nextForgetIndex - this.messages.forgotten;
    const notice = this.compressionNotice.replace('{count}', String(count));
    const keep = this.snippetChars(notice);
    const snippet = (message: Message, head: boolean): string => {
      let content = String(message.content ?? '');
      if (!content && message.tool_calls !== undefined && message.tool_calls.length > 0) {
        const names = message.tool_calls.map((call) => call.function.name || '?').join(', ');
        content = `(tool_calls: ${names})`;
      }
      const excerpt =
        charCount(content) > keep
          ? head
            ? `${headOf(content, keep)}\n...`
            : `...\n${tailOf(content, keep)}`
          : content;
      return `${message.role}: \n${excerpt}`;
    };

    const first = snippet(this.messages.at(0) as Message, true);
    const last = snippet(this.messages.at(index) as Message, false);
    return {
      role: 'system',
      content: `${notice}<too-old>\n${first}\n\n...\n\n${last}\n</too-old>`,
    };
  }

  /** Ids of the tool_calls in the newest assistant line that no `tool` line has answered. */
  getUnclosedToolCalls(): string[] {
    let index = this.messages.length - 1;
    const answered = new Set<string | undefined>();
    while (index >= 0 && this.messages.at(index)?.role === 'tool') {
      answered.add(this.messages.at(index)?.tool_call_id);
      index -= 1;
    }
    const line = index >= 0 ? this.messages.at(index) : undefined;
    if (line?.role !== 'assistant' || line.tool_calls === undefined) return [];
    return line.tool_calls.map((call: ToolCall) => call.id).filter((id) => !answered.has(id));
  }

  /** Answer every tool call the turn will never answer, so the transcript stays valid. */
  async appendUnclosedToolResults(content: string): Promise<void> {
    for (const id of this.getUnclosedToolCalls()) {
      await this.pushMessages([{ role: 'tool', tool_call_id: id, content }]);
    }
  }
}

// The transcript written down: one history unit per line (`conversation.<n>`), and one unit naming
// how many there are (`conversation`, meta `{messages, usage, forgotten}`). A turn writes its new
// lines, then advances that count atomically with an expected revision — so a half-written turn is
// never read as a whole one.
export const CONVERSATION_KEY = 'conversation';

/** What a history node says when the unit moved under the writer: the same words settings.ts keeps. */
const UNIT_CONFLICT = /changed concurrently|revision conflict/;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export class StatedModel extends CachedModel {
  readonly #scope: BindingScope;
  readonly #prefix: string;
  #loaded = false;
  #nextIndex = 0;
  /** The two units this runtime keeps open: its state and the window beside it. */
  readonly #state: ConversationStateUnit;
  readonly #window: WindowMessagesUnit;

  constructor(provider: Provider, scope: BindingScope, prefix = '', options: ModelOptions = {}) {
    super(provider, options);
    this.#scope = scope;
    this.#prefix = prefix;
    this.#state = conversationState(scope, prefix);
    this.#window = windowMessages(scope, prefix);
  }

  static messageUnit(index: number): string {
    return `${CONVERSATION_KEY}.${index}`;
  }

  get revision(): number | null {
    return this.#loaded ? this.#state.revision : null;
  }

  /** Read the transcript back: the count first, then the lines it names. */
  async load(): Promise<void> {
    // Both units stay in memory for the lifetime of this model: a save writes the revision this
    // load saw, so a turn never has to read the state back before advancing it.
    await this.#state.load();
    if (this.#state.revision === 0) {
      this.#state.meta = {
        messages: 0,
        usage: this.usage as unknown as Record<string, unknown>,
      };
      await this.#state.save();
    }
    const state = this.#state.meta;
    const total = isCount(state.messages) ? state.messages : 0;
    // A forgotten count past the end of the transcript (a half-written state) must not become the
    // place new lines start: clamp it to what history actually holds.
    const forgotten = Math.max(0, Math.min(isCount(state.forgotten) ? state.forgotten : 0, total));

    // One window unit holds the whole active window. The state count and base are what tell whether
    // it still names this transcript; the per-message units are the fallback when it does not.
    let lines: Message[] | null = null;
    await this.#window.load();
    const stored = this.#window.revision > 0 ? WindowMessages.fromStored(this.#window.meta) : null;
    if (stored !== null && stored.total === total && stored.forgotten <= forgotten) {
      lines = stored.slice(forgotten - stored.forgotten, stored.length);
    }
    if (lines === null) {
      lines = [];
      for (let index = forgotten; index < total; index += 1) {
        const unit = conversationMessage(this.#scope, this.#prefix, index);
        await unit.load();
        if (unit.revision === 0) throw new Error(`history is missing message ${index} of ${total}`);
        lines.push(unit.meta);
      }
    }
    this.messages = new WindowMessages(lines, forgotten);
    if (typeof state.usage === 'object' && state.usage !== null) {
      Object.assign(this.usage, state.usage as Partial<UsageSummary>);
    }
    this.cachedNumTokens = state.cachedNumTokens ?? 0;
    this.#loaded = true;
    this.#nextIndex = this.messages.total;
    await this.appendUnclosedToolResults('unexpected exit');
  }

  /** Store first, announce second: a reload triggered by the announcement must see the line. */
  protected override async afterPush(lines: readonly Message[]): Promise<void> {
    await this.persist();
    await super.afterPush(lines);
  }

  /** Write new transcript entries, then atomically advance the conversation state. */
  async persist(): Promise<void> {
    if (!this.#loaded) return;
    for (let index = this.#nextIndex; index < this.messages.total; index += 1) {
      const line = this.messages.absolute(index);
      if (line === undefined) continue;
      const unit = conversationMessage(this.#scope, this.#prefix, index);
      unit.meta = line;
      try {
        await unit.save();
      } catch (error) {
        // A line whose write was cut short sits at this index under a revision of its own: the
        // count never named it (this loop writes the line before the count), so the index is ours
        // now. Overwrite that leftover instead of conflicting with it on every turn - which is
        // what left an agent unable to run again after its transcript was interrupted mid-write.
        const message = error instanceof Error ? error.message : String(error ?? '');
        if (!UNIT_CONFLICT.test(message)) throw error;
        await unit.load();
        if (unit.revision === 0) throw error;
        unit.meta = line;
        await unit.save();
      }
    }
    // The prompt count is saved with the transcript, so a reload does not send the whole context
    // once more just to read `prompt_tokens`.
    this.#state.meta = {
      messages: this.messages.total,
      usage: this.usage as unknown as Record<string, unknown>,
      forgotten: this.messages.forgotten,
      cachedNumTokens: this.cachedNumTokens,
    };
    await this.#state.save();
    this.#nextIndex = this.messages.total;
  }

  /** Write the active window when the runtime closes. */
  override async close(): Promise<void> {
    if (!this.#loaded) return;
    // `load()` read this unit once at startup, so its revision is already current. Save the same
    // object directly; there is no second read to do before writing it back.
    this.#window.meta = this.messages.toJSON();
    try {
      await this.#window.save();
    } catch (error) {
      // The window is an optimization. If another writer won the race, its copy is as valid as
      // ours and the conversation units remain the source of truth; do not turn that into a warning.
      const message = error instanceof Error ? error.message : String(error);
      if (!UNIT_CONFLICT.test(message)) throw error;
    }
  }

  /** Delete every unit this transcript owns; answers the names that would not go. */
  async wipeHistory(): Promise<string[]> {
    const left: string[] = [];
    try {
      const units = await listUnits(this.#scope, this.#prefix);
      for (const unit of units) {
        const localId = unit.unitId.slice(this.#prefix.length);
        if (localId !== CONVERSATION_KEY && !localId.startsWith(`${CONVERSATION_KEY}.`)) continue;
        try {
          const stored = storedUnit(this.#scope, this.#prefix, localId);
          // `list` carries the revision; do not read every line back just to delete it.
          if (typeof unit.revision === 'number') stored.revision = unit.revision;
          else await stored.load();
          if (stored.revision > 0) await stored.delete();
        } catch {
          left.push(unit.unitId);
        }
      }
    } catch (error) {
      left.push(`*: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#loaded = false;
    this.#nextIndex = 0;
    this.messages = new WindowMessages();
    return left;
  }
}

// The provider a bus carries: `provider` (shared) or `local-provider` (the endpoint the stack runs
// itself), each with its own named rows. A row is addressed as `<node>.<name>`, so both nodes are
// usable by one agent at the same time and the choice is per row. A bare name is still accepted and
// means the near node, so a selection stored before local mode existed keeps working.
//
// This class is stateless: the conversation lives in CachedModel on this side, and the provider node
// only forwards one provider-neutral request, including the upstream handle when it returned one.
export const LOCAL_PROVIDER_NODE = 'local-provider';
export const SHARED_PROVIDER_NODE = 'provider';

/** How long the directory may take before the shared node is assumed: a turn must not fail over
 *  which names to ask. */
const PROVIDER_PROBE_MS = 500;

/** One provider stream's events, handed over as they arrive rather than polled. */
export class EventQueue<T> {
  #items: T[] = [];
  #waiters: ((value: T | undefined) => void)[] = [];
  #closed = false;

  push(value: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) waiter(value);
    else this.#items.push(value);
  }

  close(): void {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter(undefined);
  }

  async next(): Promise<T | undefined> {
    if (this.#items.length > 0) return this.#items.shift();
    if (this.#closed) return undefined;
    return await new Promise<T | undefined>((resolve) => this.#waiters.push(resolve));
  }
}

/** How long a stream may stay silent before the provider is called stuck, in milliseconds. This is
 *  an idle timeout and not a deadline for the turn: a provider is allowed to think for a long time
 *  before its first chunk, and an interval between two chunks is thinking too. */
export const STREAM_IDLE_MS = 120_000;

/** The idle timeout in force: NODE_AGENT_STREAM_IDLE_MS when it names a positive whole number of
 *  milliseconds, this package's default otherwise. */
export function streamIdleMs(): number {
  const fromEnv = Number(process.env.NODE_AGENT_STREAM_IDLE_MS ?? '');
  return Number.isSafeInteger(fromEnv) && fromEnv > 0 ? fromEnv : STREAM_IDLE_MS;
}

/** One read from a stream's queue, bounded in time: a provider that stays quiet for longer than
 *  `idleMs` is stalled, and waiting on would hang the turn. */
async function drainStreamEvent(
  waiting: Promise<Record<string, unknown> | undefined>,
  idleMs: number,
): Promise<Record<string, unknown> | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      waiting,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('provider stream stalled waiting for its next event')),
          idleMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The streams this process is waiting on, by stream id: the event arrives on the bus and the
 *  runtime hands it to the queue that id names. */
export class StreamHub {
  readonly #queues = new Map<string, EventQueue<Record<string, unknown>>>();

  open(streamId: string): EventQueue<Record<string, unknown>> {
    const queue = new EventQueue<Record<string, unknown>>();
    this.#queues.set(streamId, queue);
    return queue;
  }

  close(streamId: string): void {
    const queue = this.#queues.get(streamId);
    this.#queues.delete(streamId);
    queue?.close();
  }

  /** One event from `provider.stream.<id>`; a stream this process is not waiting on is ignored, so
   *  an event from a finished or cancelled stream cannot land in somebody else's answer. */
  deliver(value: unknown): void {
    if (typeof value !== 'object' || value === null) return;
    const event = value as Record<string, unknown>;
    const streamId = event.stream_id;
    if (typeof streamId !== 'string') return;
    this.#queues.get(streamId)?.push(event);
  }

  get size(): number {
    return this.#queues.size;
  }
}

/** The provider nodes this agent may dial, and the rows each one carries. */
export class ProviderNodes {
  readonly #bus: () => UnitContext;

  constructor(bus: () => UnitContext) {
    this.#bus = bus;
  }

  /** The provider nodes the bus carries right now, the near one first. A directory that cannot be
   *  read, or one that answers too slowly, is `provider` and nothing else. */
  async onBindingScope(): Promise<string[]> {
    let names: Set<string>;
    try {
      const listNodes = this.#bus().listNodes;
      if (listNodes === undefined) return [SHARED_PROVIDER_NODE];
      const nodes = await Promise.race([
        listNodes.call(this.#bus()),
        new Promise<never>((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('no directory in time')),
            PROVIDER_PROBE_MS,
          );
          timer.unref?.();
        }),
      ]);
      names = new Set(nodes.map((node) => node.name));
    } catch {
      return [SHARED_PROVIDER_NODE];
    }
    const found = [LOCAL_PROVIDER_NODE, SHARED_PROVIDER_NODE].filter((name) => names.has(name));
    return found.length > 0 ? found : [SHARED_PROVIDER_NODE];
  }

  /** The node a bare provider name means: the near one when the bus carries it. */
  async home(): Promise<string> {
    return (await this.onBindingScope())[0] as string;
  }

  static qualified(node: string, name: string): string {
    return `${node}.${name}`;
  }

  /** `<node>.<name>` as its two halves; a bare name is all name and no node. */
  static split(named: string): { node: string | null; name: string } {
    const at = named.indexOf('.');
    if (at < 0) return { node: null, name: named };
    const node = named.slice(0, at);
    const name = named.slice(at + 1);
    return name !== '' && (node === LOCAL_PROVIDER_NODE || node === SHARED_PROVIDER_NODE)
      ? { node, name }
      : { node: null, name: named };
  }

  /** Which of `rows` a selection names: itself when qualified, else the first row of that name. */
  static rowOf(named: string | null | undefined, rows: readonly string[]): string | null {
    if (!named) return null;
    const { node, name } = ProviderNodes.split(named);
    if (node !== null) return rows.includes(named) ? named : null;
    return rows.find((row) => ProviderNodes.split(row).name === name) ?? null;
  }

  /** Every row on every provider node that answers, each named with the node it lives on. A node
   *  that does not answer its own listing is left out instead of failing the whole list. */
  async names(): Promise<string[]> {
    const rows: string[] = [];
    for (const node of await this.onBindingScope()) {
      try {
        const state = await this.#bus().call<{ providers?: unknown }>(node, 'providers', {
          action: 'list',
        });
        const list = Array.isArray(state?.providers) ? state.providers : [];
        for (const row of list) {
          if (typeof row !== 'object' || row === null) continue;
          const name = (row as { name?: unknown }).name;
          if (typeof name === 'string' && name !== '')
            rows.push(ProviderNodes.qualified(node, name));
        }
      } catch {
        // One silent node must not hide the other's rows.
      }
    }
    return rows;
  }
}

export function abortError(): Error {
  const error = new Error('the turn was stopped');
  error.name = 'AbortError';
  return error;
}

/** Resolve with `wait`, or reject as soon as `signal` aborts. The listener is removed when the
 *  wait settles; an abort after that is somebody else's concern. */
export function abortable<T>(wait: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return wait;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(abortError());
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

/** Maps one provider chunk (`{delta, usage?, provider_state?}`) to events. */
export function chunkEvents(chunk: unknown, calls: Map<number, string>): StreamEvent[] {
  if (typeof chunk !== 'object' || chunk === null) return [];
  const payload = chunk as {
    delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown };
    usage?: unknown;
    provider_state?: unknown;
    finish_reason?: unknown;
  };
  const events: StreamEvent[] = [];
  const delta = payload.delta ?? {};
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
    events.push({ type: 'reasoning', text: delta.reasoning_content });
  }
  if (typeof delta.content === 'string' && delta.content !== '') {
    events.push({ type: 'content', text: delta.content });
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const entry of delta.tool_calls) {
      if (typeof entry !== 'object' || entry === null) continue;
      const call = entry as {
        index?: unknown;
        id?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      };
      const at = typeof call.index === 'number' ? call.index : calls.size;
      if (typeof call.id === 'string' && call.id !== '') calls.set(at, call.id);
      events.push({
        type: 'tool_call',
        index: at,
        ...(typeof call.id === 'string' && call.id !== '' ? { id: call.id } : {}),
        ...(typeof call.function?.name === 'string' && call.function.name !== ''
          ? { name: call.function.name }
          : {}),
        ...(typeof call.function?.arguments === 'string'
          ? { arguments: call.function.arguments }
          : {}),
      });
    }
  }
  const usage: TokenUsage | undefined = tokenUsage(payload.usage);
  if (usage !== undefined) events.push({ type: 'usage', usage });
  if (payload.provider_state !== undefined && payload.provider_state !== null) {
    events.push({ type: 'state', state: payload.provider_state });
  }
  if (typeof payload.finish_reason === 'string' && payload.finish_reason !== '') {
    events.push({ type: 'finish', reason: payload.finish_reason });
  }
  return events;
}

/** The topic one provider stream publishes on: the id the provider minted for that request, and
 *  nothing else - not the caller's name, which would mix two agents' deltas on one topic. */
export const STREAM_TOPIC_PREFIX = 'provider.stream.';

/** Stateless provider proxy to a provider bus node. */
/** `message` as the provider reads it: every string it carries made valid Unicode (see
 *  `wellFormed`), and no `log` -- a note about a cut is the reader's page, and a server that
 *  validates its message shape would refuse the field. */
export function wellFormedMessage(message: Message): Message {
  const calls = message.tool_calls?.map((call) => ({
    ...call,
    function: {
      ...call.function,
      ...(typeof call.function?.name === 'string' ? { name: wellFormed(call.function.name) } : {}),
      arguments: wellFormed(call.function.arguments),
    },
  }));
  const { log: _note, ...rest } = message;
  return {
    ...rest,
    ...(typeof message.content === 'string' ? { content: wellFormed(message.content) } : {}),
    ...(typeof message.reasoning_content === 'string'
      ? { reasoning_content: wellFormed(message.reasoning_content) }
      : {}),
    ...(calls !== undefined ? { tool_calls: calls } : {}),
  };
}

export class NodeProvider implements Provider {
  readonly #bus: () => BindingScope;
  readonly #nodes: ProviderNodes;
  readonly #hub: StreamHub;
  readonly name: string | null;
  /** The idle timeout in force, read per stream when the agent hands one in: it is a setting, and a
   *  setting changes without the provider object being rebuilt. */
  readonly #idleMs: (() => number) | undefined;

  constructor(
    bus: () => BindingScope,
    nodes: ProviderNodes,
    hub: StreamHub,
    name: string | null,
    idleMs?: () => number,
  ) {
    this.#bus = bus;
    this.#nodes = nodes;
    this.#hub = hub;
    this.name = name;
    this.#idleMs = idleMs;
  }

  #missing(): string {
    return "no provider node is on the bus — connect @node-agent/provider, then select its provider in this agent's page";
  }

  /** Where one provider capability is dialled, and the bare name the node knows the row by. */
  async #route(capability: string): Promise<{ node: string; cap: string; name: string }> {
    const selected = this.name ?? (await this.#nodes.names())[0] ?? null;
    if (selected === null) throw new Error(this.#missing());
    const { node, name } = ProviderNodes.split(selected);
    return { node: node ?? (await this.#nodes.home()), cap: capability, name };
  }

  #request(args: Record<string, unknown>, request: ChatRequest): Record<string, unknown> {
    return {
      ...args,
      // Nothing leaves this package carrying half a surrogate pair: a lone half is not valid
      // Unicode, and a server that reads strict JSON refuses the whole request over it.
      messages: request.messages.map(wellFormedMessage),
      ...(request.tools !== undefined && request.tools.length > 0 ? { tools: request.tools } : {}),
      ...(request.max_completion_tokens !== undefined
        ? { max_completion_tokens: request.max_completion_tokens }
        : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatReply> {
    const { node, cap, name } = await this.#route('chat');
    const reply = await this.#bus().call<{
      message?: { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown };
      usage?: unknown;
    }>(node, cap, this.#request({ name }, request));
    const message = reply?.message ?? {};
    const calls = Array.isArray(message.tool_calls)
      ? (message.tool_calls as ToolCall[])
      : undefined;
    const usage = tokenUsage(reply?.usage);
    return {
      content: typeof message.content === 'string' ? message.content : null,
      ...(typeof message.reasoning_content === 'string'
        ? { reasoning_content: message.reasoning_content }
        : {}),
      ...(calls !== undefined && calls.length > 0 ? { tool_calls: calls } : {}),
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  /** Stream one answer through the provider node.
   *
   *  Three calls, in this order, because the bus only delivers an event to a node that was already
   *  subscribed when it was published: ask for a stream id, subscribe to `provider.stream.<id>`, and
   *  only then say the stream may start. The provider dials the model on `stream_ready`, so no delta
   *  can be published into a room nobody is in yet - the id comes back first, always. The
   *  subscription is dropped in `finally`, whichever way the stream ends, and a stream that did not
   *  finish is cancelled by that same id. */
  async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    if (request.signal?.aborted) throw abortError();
    const { node, name } = await abortable(this.#route('start_stream'), request.signal);
    const started = await abortable(
      this.#bus().call<{ stream_id?: unknown }>(
        node,
        'start_stream',
        this.#request({ name }, request),
      ),
      request.signal,
    );
    const streamId = typeof started?.stream_id === 'string' ? started.stream_id.trim() : '';
    if (streamId === '')
      throw new Error('the provider answered a stream request without a stream id');
    const topic = `${STREAM_TOPIC_PREFIX}${streamId}`;
    // Opened before the subscription, so an event that lands while `subscribe` is still in flight has
    // somewhere to go rather than being dropped as an unknown id.
    const queue = this.#hub.open(streamId);

    let listening = false;
    let completed = false;
    let ended = false;
    const callIndexes = new Map<number, string>();
    // One idle timeout for the whole stream: a provider that stalls between events fails the turn,
    // while one that merely thinks for longer than a chunk usually takes is left alone. The
    // deployment's number: NODE_AGENT_STREAM_IDLE_MS, or this package's default under it.
    const idleMs = this.#idleMs?.() ?? streamIdleMs();
    try {
      await abortable(this.#bus().subscribe(topic, node), request.signal);
      listening = true;
      await abortable(
        this.#bus().call(node, 'stream_ready', { stream_id: streamId }),
        request.signal,
      );
      while (true) {
        if (request.signal?.aborted) throw abortError();
        const event = await abortable(drainStreamEvent(queue.next(), idleMs), request.signal);
        if (event === undefined) throw new Error('the provider stream ended without a done event');
        const kind = event.event;
        if (kind === 'chunk') {
          for (const chunkEvent of chunkEvents(event.chunk, callIndexes)) yield chunkEvent;
        } else if (kind === 'error') {
          throw new Error(String(event.error ?? 'provider stream failed'));
        } else if (kind === 'done') {
          completed = true;
          break;
        }
      }
      ended = true;
      yield { type: 'end' };
    } finally {
      this.#hub.close(streamId);
      if (!completed && !ended) {
        // Cancel is best effort and must not make stop inherit the provider's delay.
        void this.#bus()
          .call(node, 'cancel_stream', { stream_id: streamId })
          .catch(() => undefined);
      }
      if (listening) await this.#stopListening(topic, node);
    }
  }

  /** Drop the subscription of one finished stream. A bus that cannot unsubscribe has nothing to
   *  undo: the subscription lives as long as this node's connection, and the events of a finished
   *  stream are dropped by `StreamHub` because its id is no longer open. */
  async #stopListening(topic: string, node: string): Promise<void> {
    try {
      await this.#bus().unsubscribe?.(topic, node);
    } catch {
      // A cleanup that cannot be answered does not change how the stream ended.
    }
  }
}
