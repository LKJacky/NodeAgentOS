import { createHash } from 'node:crypto';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  pruneMessages,
  validateModelMessages,
  assistantModelMessageSchema,
  dynamicTool,
  generateText,
  jsonSchema,
  streamText,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
  type UserContent,
} from 'ai';
import {
  blankProviderMessage,
  optionalString,
  Provider,
  refuseExtraBody,
  extraBodyOf,
  mergeExtraBody,
  thinkingEffort,
  timeoutOf,
  type ChatOutput,
  type Fetcher,
  type JsonObject,
  type Message,
  type StreamOutput,
  type ToolCall,
  type ToolSpec,
  type Usage,
} from './base.js';
import { scrubSurrogates } from './wellformed.js';
import { resolveUpstream, upstreamModel } from './ai-upstream.js';

const timeoutDispatchers = new Map<number, Agent>();

/** Node's built-in fetch inherits undici's 300s headers/body timeout, so a long
 * non-streaming generation (or a slow first stream chunk) dies before the provider's
 * own timeout can fire. Keep the configured timeout on our dispatcher; injected
 * fetchers (tests/embedders) are left untouched. */
function providerFetcher(fetcher: Fetcher, timeout: number | null): Fetcher {
  if (fetcher !== globalThis.fetch) return fetcher;
  const timeoutMs = timeout == null ? 0 : Math.max(1, Math.round(timeout * 1000));
  let dispatcher = timeoutDispatchers.get(timeoutMs);
  if (!dispatcher) {
    dispatcher = new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
    timeoutDispatchers.set(timeoutMs, dispatcher);
  }
  return ((input, init) =>
    undiciFetch(input as never, {
      ...(init as unknown as Record<string, unknown>),
      dispatcher,
    } as never) as unknown as Promise<Response>) as Fetcher;
}

function reasoningOf(data: JsonObject) {
  const effort = thinkingEffort(data);
  switch (effort) {
    case null:
      return undefined;
    case 'provider-default':
    case 'none':
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return effort;
    default:
      throw new Error(`Unsupported AI SDK thinking_effort: ${effort}`);
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? '');
}

function userContent(content: unknown): UserContent {
  if (!Array.isArray(content)) return text(content);
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'image_url') {
      const url = part.image_url?.url ?? part.image_url;
      return { type: 'image', image: new URL(url) };
    }
    throw new Error(`Unsupported AI SDK content part: ${part.type}`);
  });
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// History keeps its public shape. ProviderState stores only each part's provider-private options
// (encrypted reasoning, thinking signatures, item ids) for one route; text, reasoning and
// tool-call payloads are rebuilt from the public message when the transcript is replayed.
class ProviderState {
  private static readonly VERSION = 2;

  static capture(source: string, messages: ModelMessage[]): JsonObject | undefined {
    const message = messages.find((m) => m.role === 'assistant');
    const parts = Array.isArray(message?.content) ? (message.content as unknown[]) : null;
    if (parts === null || !ProviderState.replayable(parts)) return;
    return {
      type: 'ai-sdk',
      v: ProviderState.VERSION,
      d: ProviderState.digest(source, ProviderState.visibleOfParts(parts)),
      parts: parts.map(ProviderState.encodePart),
    };
  }

  /** The SDK assistant message rebuilt from the public fields plus the saved part metadata, or
   *  null when the state is missing, foreign, stale or malformed (the caller then falls back to
   *  the public fields alone). Legacy full-message states are still read. */
  static restore(source: string, message: Message): ModelMessage | null {
    const saved = message.provider_state;
    if (!saved || saved.type !== 'ai-sdk') return null;
    if (saved.v !== ProviderState.VERSION) return ProviderState.legacy(source, message, saved);
    if (typeof saved.d !== 'string' || saved.d !== ProviderState.digest(source, message)) {
      return null;
    }
    if (!Array.isArray(saved.parts)) return null;
    const body = typeof message.content === 'string' ? message.content : '';
    const reasoning = message.reasoning_content ?? '';
    const calls = message.tool_calls ?? [];
    let textAt = 0;
    let reasoningAt = 0;
    let callAt = 0;
    const content: unknown[] = [];
    for (const raw of saved.parts as unknown[]) {
      const part = ProviderState.objectOf(raw);
      if (part === null) return null;
      let providerOptions: JsonObject | undefined;
      if (part.o !== undefined) {
        providerOptions = ProviderState.objectOf(part.o) ?? undefined;
        if (providerOptions === undefined) return null;
      }
      if (part.k === 'r' || part.k === 'x') {
        if (typeof part.n !== 'number' || !Number.isSafeInteger(part.n) || part.n < 0) return null;
        const text = part.k === 'r' ? reasoning : body;
        const at = part.k === 'r' ? reasoningAt : textAt;
        const piece = text.slice(at, at + part.n);
        if (piece.length !== part.n) return null;
        if (part.k === 'r') reasoningAt += part.n;
        else textAt += part.n;
        content.push({
          type: part.k === 'r' ? 'reasoning' : 'text',
          text: piece,
          ...(providerOptions !== undefined && { providerOptions }),
        });
        continue;
      }
      if (part.k === 'c') {
        const call = calls[callAt++];
        const name = call?.function?.name;
        if (!call?.id || !name) return null;
        content.push({
          type: 'tool-call',
          toolCallId: call.id,
          toolName: name,
          input: toolInput(call.function?.arguments),
          ...(providerOptions !== undefined && { providerOptions }),
        });
        continue;
      }
      if (part.k === 'z' && 'p' in part) {
        content.push(part.p);
        continue;
      }
      return null;
    }
    if (textAt !== body.length || reasoningAt !== reasoning.length || callAt !== calls.length) {
      return null;
    }
    const parsed = assistantModelMessageSchema.safeParse({ role: 'assistant', content });
    if (!parsed.success || !Array.isArray(parsed.data.content)) return null;
    const rebuilt = parsed.data.content as unknown[];
    if (ProviderState.digest(source, ProviderState.visibleOfParts(rebuilt)) !== saved.d)
      return null;
    return parsed.data;
  }

  private static legacy(source: string, message: Message, saved: JsonObject): ModelMessage | null {
    if (saved.source !== source || saved.digest !== ProviderState.digestOf(message)) return null;
    const parsed = assistantModelMessageSchema.safeParse(saved.message);
    if (!parsed.success || !Array.isArray(parsed.data.content)) return null;
    const parts = parsed.data.content as unknown[];
    if (
      !ProviderState.replayable(parts) ||
      ProviderState.digestOf(ProviderState.visibleOfParts(parts)) !== saved.digest
    )
      return null;
    return parsed.data;
  }

  private static digest(source: string, message: Message): string {
    return hash([source, ...ProviderState.visible(message)]).slice(0, 32);
  }
  private static digestOf(message: Message): string {
    return hash(ProviderState.visible(message));
  }
  private static visible(message: Message): unknown[] {
    return [
      message.content ?? '',
      message.reasoning_content ?? '',
      (message.tool_calls ?? []).map((c) => [c.id, c.function?.name, c.function?.arguments]),
    ];
  }
  private static visibleOfParts(parts: readonly unknown[]): Message {
    const content: string[] = [];
    const reasoning: string[] = [];
    const calls: ToolCall[] = [];
    for (const raw of parts) {
      const part = ProviderState.objectOf(raw);
      if (part === null) continue;
      if (part.type === 'text' && typeof part.text === 'string') content.push(part.text);
      else if (part.type === 'reasoning' && typeof part.text === 'string')
        reasoning.push(part.text);
      else if (part.type === 'tool-call')
        calls.push(
          callOf({
            toolCallId: typeof part.toolCallId === 'string' ? part.toolCallId : '',
            toolName: typeof part.toolName === 'string' ? part.toolName : '',
            input: part.input,
          }),
        );
    }
    return { content: content.join(''), reasoning_content: reasoning.join(''), tool_calls: calls };
  }
  private static replayable(parts: readonly unknown[]): boolean {
    let hasPrivate = false;
    for (const raw of parts) {
      const part = ProviderState.objectOf(raw);
      if (part === null) return false;
      if (part.type === 'reasoning' || ('providerOptions' in part && part.providerOptions)) {
        hasPrivate = true;
      }
      if (
        part.type !== 'reasoning' &&
        part.type !== 'text' &&
        part.type !== 'tool-call' &&
        part.type !== 'custom'
      )
        return false;
    }
    return hasPrivate;
  }
  private static encodePart(raw: unknown): JsonObject {
    const part = ProviderState.objectOf(raw);
    if (part === null) return { k: 'z', p: raw };
    const o = ProviderState.optionsOf(part);
    if (
      part.type === 'reasoning' &&
      typeof part.text === 'string' &&
      ProviderState.onlyKeys(part, ['type', 'text', 'providerOptions'])
    )
      return { k: 'r', n: part.text.length, ...(o && { o }) };
    if (
      part.type === 'text' &&
      typeof part.text === 'string' &&
      ProviderState.onlyKeys(part, ['type', 'text', 'providerOptions'])
    )
      return { k: 'x', n: part.text.length, ...(o && { o }) };
    if (
      part.type === 'tool-call' &&
      typeof part.toolCallId === 'string' &&
      typeof part.toolName === 'string' &&
      part.providerExecuted !== true &&
      ProviderState.onlyKeys(part, [
        'type',
        'toolCallId',
        'toolName',
        'input',
        'providerExecuted',
        'providerOptions',
      ])
    )
      return { k: 'c', ...(o && { o }) };
    return { k: 'z', p: raw };
  }
  private static optionsOf(part: Record<string, unknown>): JsonObject | undefined {
    const options = ProviderState.objectOf(part.providerOptions);
    return options && Object.keys(options).length > 0 ? options : undefined;
  }
  private static onlyKeys(part: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(part).every((key) => keys.includes(key));
  }
  private static objectOf(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  }
}

// Models occasionally emit malformed JSON for tool arguments, and a stopped stream can leave a
// partial call. History still has to be replayable: the matching tool result already carries the
// error text, so an unreadable input becomes an empty object rather than breaking every later round.
function toolInput(raw: string | undefined): unknown {
  try {
    const parsed: unknown = JSON.parse(raw === undefined || raw === '' ? '{}' : raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
  } catch {
    // Fall through to the empty object below.
  }
  return {};
}

// The neutral tool result carries only an id; the SDK also needs the original name.
function transcript(messages: Message[], source: string): ModelMessage[] {
  const names = new Map<string, string>();
  return messages.map((message) => {
    const { role, content, tool_calls, tool_call_id, name } = message;
    switch (role) {
      case 'system':
      case 'developer':
        return { role: 'system', content: text(content) };
      case 'user':
        return { role, content: userContent(content) };
      case 'assistant': {
        const calls = (tool_calls ?? []).map((call) => {
          const toolName = call.function?.name;
          if (!toolName || !call.id) throw new Error('AI SDK tool call needs id and name');
          names.set(call.id, toolName);
          return {
            type: 'tool-call' as const,
            toolCallId: call.id,
            toolName,
            input: toolInput(call.function?.arguments),
          };
        });
        const replay = ProviderState.restore(source, message);
        if (replay !== null) return replay;
        // Reasoning is replayed only from the SDK parts above (encrypted reasoning items on
        // Responses, reasoning_content on Chat Completions), and only when the visible answer,
        // reasoning and tool calls are unchanged. Public fields from another wire (or a rebuilt
        // history) are never forwarded: that is how Anthropic thinking stays private.
        return {
          role,
          content: [...(content ? [{ type: 'text' as const, text: text(content) }] : []), ...calls],
        };
      }
      case 'tool': {
        const toolName = tool_call_id && (name || names.get(tool_call_id));
        if (!tool_call_id || !toolName) throw new Error('AI SDK tool result needs a matching call');
        return {
          role,
          content: [
            {
              type: 'tool-result',
              toolCallId: tool_call_id,
              toolName,
              output: { type: 'text', value: text(content) },
            },
          ],
        };
      }
      default:
        throw new Error(`Invalid AI SDK message role: ${role}`);
    }
  });
}

// Some wires only accept a single leading system block. Keep the initial policy there;
// represent later agent notices at their original point instead of moving them before the task.
function wireTranscript(messages: Message[], protocol: string, source: string): ModelMessage[] {
  const cleaned = scrubSurrogates(messages);
  const converted = transcript(cleaned, source);
  // Legacy and foreign rows are rebuilt from public fields, never raw provider options.
  const checked = validateModelMessages({
    messages: converted,
    allowTrailingPendingToolCalls: false,
  });
  // Empty placeholders are repairable. Never prune away evidence of a broken tool exchange.
  const issue = checked.issues.find((i) => i.code !== 'empty-message');
  if (issue)
    throw new Error(`AI SDK history: ${issue.code} at message ${issue.messageIndex ?? '?'}`);
  const history = pruneMessages({
    messages: converted,
    reasoning: 'none',
    toolCalls: 'none',
    emptyMessages: 'remove',
  });
  if (!history.length) throw new Error('AI SDK empty-history');
  if (
    !protocol.endsWith('-completion') &&
    ![
      'google',
      'google-interactions',
      'google-vertex',
      'vertex-gemini',
      'vertex-interactions',
      'amazon-bedrock',
    ].includes(protocol)
  )
    return history;
  const leading: string[] = [];
  const rest: ModelMessage[] = [];
  for (const message of history) {
    if (message.role !== 'system') rest.push(message);
    else if (rest.length === 0) leading.push(message.content);
    else rest.push({ role: 'user', content: `[Agent notice]\n${message.content}` });
  }
  if (leading.length) rest.unshift({ role: 'system', content: leading.join('\n\n') });
  return rest;
}

// The tools are the start of every prompt, so their order has to be byte-stable across rounds:
// a caller that rebuilds the list in another order would otherwise miss the prefix cache on the
// very first block. Sort by name once, here, where the wire shape is decided.
function orderedTools(tools: readonly ToolSpec[]): ToolSpec[] {
  return [...tools].sort((a, b) => {
    const left = a.function?.name ?? '';
    const right = b.function?.name ?? '';
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function toolSet(tools?: ToolSpec[] | null): ToolSet | undefined {
  if (!tools?.length) return undefined;
  return Object.fromEntries(
    orderedTools(tools).map(({ function: fn }) => {
      if (!fn?.name) throw new Error('AI SDK tool needs a function name');
      // No execute callback: the agent owns tool execution and the next turn.
      return [
        fn.name,
        dynamicTool({
          description: fn.description,
          inputSchema: jsonSchema(fn.parameters ?? { type: 'object', properties: {} }),
          strict: fn.strict,
        }),
      ];
    }),
  );
}

function callOf(call: { toolCallId: string; toolName: string; input: unknown }): ToolCall {
  return {
    id: call.toolCallId,
    type: 'function',
    function: { name: call.toolName, arguments: JSON.stringify(call.input) },
  };
}

function usageOf(usage: LanguageModelUsage): Usage | null {
  const { inputTokens, outputTokens, totalTokens } = usage;
  if (inputTokens == null && outputTokens == null && totalTokens == null) return null;
  // The SDK turns OpenAI's input_tokens_details.cached_tokens into inputTokenDetails.cacheReadTokens;
  // surfacing it is the only way a caller can tell whether the prompt cache was reused.
  const cached = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  return {
    prompt_tokens: inputTokens ?? 0,
    completion_tokens: outputTokens ?? 0,
    total_tokens: totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0),
    ...(cached > 0 && { cached_tokens: cached }),
  };
}

export class AiSdkProvider extends Provider {
  readonly host: string;
  private readonly upstream;
  private readonly config;
  private readonly fetcher: Fetcher;

  constructor(data: JsonObject, fetcher: Fetcher) {
    super();
    this.upstream = resolveUpstream(data);
    const chat = ['openai', 'openai-compatible', 'deepseek'].includes(this.upstream.protocol);
    if (!chat) refuseExtraBody(data, 'AI SDK');
    const extra = extraBodyOf(data);
    const organization = optionalString(data, 'organization');
    this.config = {
      upstream: this.upstream.selected,
      ...(chat && { extra_body: extra }),
      ...(organization && { organization }),
      ...(this.upstream.workspaceId && { workspace_id: this.upstream.workspaceId }),
      type: 'ai-sdk',
      model_name: optionalString(data, 'model_name') ?? '',
      api_key: optionalString(data, 'api_key'),
      base_url: optionalString(data, 'base_url'),
      timeout: timeoutOf(data, 'AI SDK'),
      thinking_effort: reasoningOf(data) ?? null,
    };
    // Keep legacy settings round-trippable, but never send an OpenAI organization to a proxy.
    const sendOrganization =
      ['openai', 'openai-compatible', 'responses', 'openai-completion'].includes(
        this.upstream.protocol,
      ) &&
      new URL(this.upstream.baseURL).origin === 'https://api.openai.com' &&
      organization;
    const modelFetcher = providerFetcher(fetcher, this.config.timeout);
    this.fetcher =
      !extra && !sendOrganization
        ? modelFetcher
        : (input, init) => {
            const headers = new Headers(init?.headers);
            if (sendOrganization) headers.set('OpenAI-Organization', sendOrganization);
            const body =
              extra && typeof init?.body === 'string'
                ? JSON.stringify(mergeExtraBody(JSON.parse(init.body), extra))
                : init?.body;
            return modelFetcher(input, { ...init, headers, body });
          };
    this.host = new URL(this.upstream.baseURL).host;
  }

  dump(): JsonObject {
    return { ...this.config };
  }

  private source() {
    return hash([
      this.name,
      this.upstream.protocol,
      this.upstream.baseURL,
      this.upstream.workspaceId,
      this.config.model_name,
    ]);
  }

  /** Which providerOptions namespace the Responses wire reads the cache key from. Chat Completions
   *  has no such field: the same stable prefix (leading system/developer blocks, sorted tools) is
   *  cached automatically on both wires. */
  private cacheProvider(): 'openai' | 'azure' | null {
    if (this.upstream.protocol === 'responses') return 'openai';
    if (this.upstream.protocol === 'azure') return 'azure';
    return null;
  }

  private providerOptions() {
    const name = this.cacheProvider();
    if (name === null) return undefined;
    // The cache key is a hash of this provider row: every request the row serves is routed to the
    // same shard. The wire is stateless (`store: false`), so nothing relies on server-side items;
    // encrypted reasoning is requested so a replayed reasoning part can travel inline instead of as
    // an item_reference. `prompt_cache_retention` is a row setting we removed and is not sent.
    return {
      [name]: {
        promptCacheKey: `na-${this.source().slice(0, 32)}`,
        store: false,
        include: ['reasoning.encrypted_content'],
      },
    };
  }

  private async options(messages: Message[], tools?: ToolSpec[] | null, limit?: number | null) {
    const { api_key, model_name, thinking_effort, timeout } = this.config;
    // Only explicitly anonymous protocols can omit a key; never use host credentials.
    if ((!api_key?.trim() && !this.upstream.anonymous) || !model_name.trim())
      throw new Error(blankProviderMessage());
    const providerOptions = this.providerOptions();
    return {
      model: await upstreamModel(this.upstream, model_name, api_key, this.fetcher),
      // The agent inserts system notices mid-turn; moving them to instructions would reorder history.
      allowSystemInMessages: true,
      messages: wireTranscript(messages, this.upstream.protocol, this.source()),
      tools: toolSet(tools),
      maxOutputTokens: limit ?? undefined,
      reasoning: thinking_effort ?? undefined,
      timeout: timeout == null ? undefined : timeout * 1000,
      maxRetries: 0,
      ...(providerOptions && { providerOptions }),
    };
  }

  async chat(
    messages: Message[],
    tools?: ToolSpec[] | null,
    limit?: number | null,
  ): Promise<ChatOutput> {
    const options = await this.options(messages, tools, limit);
    const result = await this.attempt(() => generateText(options));
    const state = ProviderState.capture(this.source(), result.responseMessages);
    return {
      message: {
        role: 'assistant',
        content: result.text,
        ...(state && { provider_state: state }),
        ...(result.finalStep.reasoningText && {
          reasoning_content: result.finalStep.reasoningText,
        }),
        ...(result.toolCalls.length && { tool_calls: result.toolCalls.map(callOf) }),
      },
      usage: usageOf(result.usage),
    };
  }

  async *chatStream(
    messages: Message[],
    tools?: ToolSpec[] | null,
    limit?: number | null,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamOutput, void, unknown> {
    const options = await this.options(messages, tools, limit);
    const source = this.source();
    yield* this.attemptStream(async function* () {
      const result = streamText({ ...options, abortSignal: signal, onError: () => {} });
      let index = 0;
      for await (const part of result.stream) {
        switch (part.type) {
          case 'text-delta':
            yield { delta: { content: part.text } };
            break;
          case 'reasoning-delta':
            yield { delta: { reasoning_content: part.text } };
            break;
          case 'tool-call':
            yield { delta: { tool_calls: [{ ...callOf(part), index: index++ }] } };
            break;
          case 'finish': {
            const state = ProviderState.capture(source, await result.responseMessages);
            yield {
              delta: {},
              usage: usageOf(part.totalUsage),
              finish_reason: part.finishReason,
              ...(state && { provider_state: state }),
            };
            break;
          }
          case 'error':
            throw part.error;
          case 'abort':
            throw signal?.reason ?? new DOMException('AI SDK request aborted', 'AbortError');
        }
      }
    }, signal);
  }
}
