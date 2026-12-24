import { createHash } from 'node:crypto';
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

// History retains its public shape. Cache the SDK assistant parts only for their original
// route, and only while the visible reply, reasoning and tool calls are unchanged.
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function digest(message: Message) {
  return hash([
    message.content ?? '',
    message.reasoning_content ?? '',
    (message.tool_calls ?? []).map((c) => [c.id, c.function?.name, c.function?.arguments]),
  ]);
}
function sdkState(source: string, messages: ModelMessage[]): JsonObject | undefined {
  const message = messages.find((m) => m.role === 'assistant');
  if (!message || !Array.isArray(message.content)) return;
  const parts = message.content;
  if (!parts.some((p) => p.type === 'reasoning' || ('providerOptions' in p && p.providerOptions)))
    return;
  if (
    parts.some(
      (p) =>
        p.type !== 'reasoning' &&
        p.type !== 'text' &&
        p.type !== 'tool-call' &&
        p.type !== 'custom',
    )
  )
    return;
  const visible: Message = {
    content: parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join(''),
    reasoning_content: parts
      .filter((p) => p.type === 'reasoning')
      .map((p) => p.text)
      .join(''),
    tool_calls: parts.filter((p) => p.type === 'tool-call').map(callOf),
  };
  return { type: 'ai-sdk', source, digest: digest(visible), message };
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
        const saved = message.provider_state;
        if (
          saved?.type === 'ai-sdk' &&
          saved.source === source &&
          saved.digest === digest(message)
        ) {
          const parsed = assistantModelMessageSchema.safeParse(saved.message);
          if (parsed.success && sdkState(source, [parsed.data])?.digest === saved.digest)
            return parsed.data;
        }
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
    this.fetcher =
      !extra && !sendOrganization
        ? fetcher
        : (input, init) => {
            const headers = new Headers(init?.headers);
            if (sendOrganization) headers.set('OpenAI-Organization', sendOrganization);
            const body =
              extra && typeof init?.body === 'string'
                ? JSON.stringify(mergeExtraBody(JSON.parse(init.body), extra))
                : init?.body;
            return fetcher(input, { ...init, headers, body });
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
    const state = sdkState(this.source(), result.responseMessages);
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
            const state = sdkState(source, await result.responseMessages);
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
