import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  buildProvider,
  AiSdkProvider,
  HttpError,
  ProviderCallError,
  RETRY_ATTEMPTS,
  retryAfterMsOf,
  retryDelaySeconds,
  retryPause,
  retryPolicy,
  type RetryPolicy,
  type StreamOutput,
  UnreachableError,
} from '../src/providers/index.ts';

type Seen = { url: string; init: RequestInit };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sse(events: string[]): Response {
  return new Response(
    events.map((event) => `event: ${JSON.parse(event).type}\ndata: ${event}\n\n`).join(''),
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

test('openai chat sends the neutral transcript and returns a neutral message', async () => {
  const seen: Seen[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return json({
      choices: [{ message: { role: 'assistant', content: 'hello' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'openai',
      api_key: 'sk-test',
      organization: 'org_1',
      model_name: 'gpt-test',
      base_url: 'https://example.test/v1/',
      thinking_effort: 'high',
    },
    fetcher,
  );
  const out = await provider.chat([{ role: 'user', content: 'hi', usage: 1 }], null, 12);
  assert.equal(seen[0]?.url, 'https://example.test/v1/chat/completions');
  const headers = new Headers(seen[0]?.init.headers);
  assert.equal(headers.get('authorization'), 'Bearer sk-test');
  assert.equal(
    headers.get('openai-organization'),
    null,
    'custom endpoints never receive the organization',
  );
  assert.equal(provider.dump().organization, 'org_1');
  const body = JSON.parse(String(seen[0]?.init.body));
  assert.equal(body.model, 'gpt-test');
  assert.equal(body.max_tokens, 12);
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.messages[0].usage, undefined, 'local timing fields do not reach the wire');
  assert.equal(out.message.content, 'hello');
  assert.deepEqual(out.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
});

test('a deepseek row is the chat-completions wire with the DeepSeek house rules', async () => {
  const seen: Seen[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return json({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: null });
  }) as typeof fetch;

  const row = { type: 'deepseek', api_key: 'sk-test', model_name: 'deepseek-flash' };
  const provider = buildProvider(row, fetcher);
  assert.ok(provider instanceof AiSdkProvider, 'the row builds its own class');
  assert.equal(provider.dump().upstream, 'deepseek', 'and saves itself under its own protocol');

  await provider.chat(
    [
      { role: 'user', content: 'now?' },
      // The model called a tool without thinking: the line never had the field.
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'now', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '12:00' },
      // An ordinary answer is left exactly as it is.
      { role: 'assistant', content: 'sure' },
    ],
    [{ type: 'function', function: { name: 'now' } }],
    8,
  );
  assert.equal(
    seen[0]?.url,
    'https://api.deepseek.com/chat/completions',
    'a row with no address still reaches DeepSeek',
  );
  const body = JSON.parse(String(seen[0]?.init.body));
  assert.equal(body.messages[1].reasoning_content, '', 'the key DeepSeek insists on is filled in');
  assert.ok(!body.messages[3].reasoning_content);

  // The same transcript on the generic wire keeps no such field: it is DeepSeek's rule.
  const generic = buildProvider(
    {
      type: 'openai',
      api_key: 'sk-test',
      model_name: 'gpt-test',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  await generic.chat(
    [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'now', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c', content: 'ok' },
    ],
    null,
    8,
  );
  const other = JSON.parse(String(seen[1]?.init.body));
  assert.equal('reasoning_content' in other.messages[0], false);
});

test('a deepseek effort becomes its thinking switch, and none turns it off', async () => {
  const bodies: any[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return json({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: null });
  }) as typeof fetch;
  const build = (thinking_effort?: string) =>
    buildProvider(
      {
        type: 'deepseek',
        api_key: 'sk-test',
        model_name: 'deepseek-flash',
        ...(thinking_effort === undefined ? {} : { thinking_effort }),
      },
      fetcher,
    );
  await build().chat([{ role: 'user', content: 'x' }], null, 8);
  assert.equal('thinking' in bodies[0], false, 'no effort leaves the endpoint default alone');
  await build('medium').chat([{ role: 'user', content: 'x' }], null, 8);
  assert.deepEqual(bodies[1].thinking, { type: 'enabled' });
  assert.equal(bodies[1].reasoning_effort, 'low', 'the preset maps onto the DeepSeek ladder');
  await build('none').chat([{ role: 'user', content: 'x' }], null, 8);
  assert.deepEqual(bodies[2].thinking, { type: 'disabled' });
  assert.equal('reasoning_effort' in bodies[2], false);
});

test('anthropic uses the official client and the Messages translation', async () => {
  const seen: Seen[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return json({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-test',
      content: [
        { type: 'text', text: 'hello' },
        { type: 'tool_use', id: 'tool_1', name: 'read', input: { path: 'a' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 4, output_tokens: 3 },
    });
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'anthropic',
      api_key: 'sk-ant',
      model_name: 'claude-test',
      base_url: 'https://claude.test/v1',
    },
    fetcher,
  );
  const out = await provider.chat(
    [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'tool_0', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'tool_0', content: 'file' },
    ],
    [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
  );
  assert.equal(seen[0]?.url, 'https://claude.test/v1/messages');
  const headers = new Headers(seen[0]?.init.headers);
  assert.equal(headers.get('x-api-key'), 'sk-ant');
  assert.ok(headers.get('anthropic-version'));
  const body = JSON.parse(String(seen[0]?.init.body));
  assert.ok(body.max_tokens > 0);
  assert.equal(body.messages[0].role, 'user');
  assert.match(JSON.stringify(body.system), /be brief/);
  assert.match(JSON.stringify(body.messages[0]), /hi/);
  assert.equal(body.messages[1].content[0].type, 'tool_use');
  assert.equal(body.messages[2].content[0].type, 'tool_result');
  assert.equal(out.message.content, 'hello');
  assert.deepEqual(out.message.tool_calls?.[0]?.function, {
    name: 'read',
    arguments: '{"path":"a"}',
  });
  assert.deepEqual(out.usage, { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 });
});

test('anthropic stream events become neutral deltas and a provider state', async () => {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [],
        usage: { input_tokens: 2, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hello' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  const fetcher = (async () => sse(events.map((event) => JSON.stringify(event)))) as typeof fetch;
  const provider = buildProvider(
    { type: 'anthropic', api_key: 'sk-ant', model_name: 'claude-test' },
    fetcher,
  );
  const chunks = [];
  for await (const chunk of provider.chatStream([{ role: 'user', content: 'hi' }]))
    chunks.push(chunk);
  assert.equal(chunks.at(-1)?.usage?.prompt_tokens, 2);
  assert.equal(chunks[0]?.delta.reasoning_content, 'plan');
  assert.equal(chunks.map((c) => c.delta.content).join(''), 'hello');
  const last = chunks.at(-1);
  assert.equal(last?.delta ? Object.keys(last.delta).length : -1, 0);
  assert.match(JSON.stringify(last?.provider_state), /signature/);
});

test('responses sends the full history without reusing a response handle', async () => {
  const seen: Seen[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return json({
      id: 'resp_1',
      created_at: 123,
      model: 'gpt-5',
      status: 'completed',
      output: [
        {
          type: 'message',
          id: 'm1',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'hello', annotations: [] }],
        },
        {
          type: 'function_call',
          id: 'f1',
          call_id: 'call_1',
          name: 'read',
          arguments: '{"path":"a"}',
        },
      ],
      usage: { input_tokens: 3, output_tokens: 2 },
    });
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  const out = await provider.chat(
    [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ],
    null,
    null,
  );
  assert.equal(seen[0]?.url, 'https://example.test/v1/responses');
  const body = JSON.parse(String(seen[0]?.init.body));
  assert.match(JSON.stringify(body.input), /be brief/);
  assert.equal(out.message.tool_calls?.[0]?.id, 'call_1');
  assert.deepEqual(out.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
});

test('responses streams text, a tool call and usage as neutral chunks', async () => {
  const seen: Seen[] = [];
  const events = [
    { type: 'response.created', response: { id: 'resp_2', created_at: 123, model: 'gpt-5' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'm1', role: 'assistant', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: 'm1',
      content_index: 0,
      output_index: 0,
      delta: 'he',
    },
    {
      type: 'response.output_text.delta',
      item_id: 'm1',
      content_index: 0,
      output_index: 0,
      delta: 'llo',
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'f1', call_id: 'call_9', name: 'read', arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'f1',
      output_index: 1,
      delta: '{"path"',
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'f1',
      output_index: 1,
      delta: ':"a"}',
    },
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: {
        status: 'completed',
        type: 'function_call',
        id: 'f1',
        call_id: 'call_9',
        name: 'read',
        arguments: '{"path":"a"}',
      },
    },
    {
      type: 'response.completed',
      response: {
        id: 'resp_2',
        created_at: 123,
        model: 'gpt-5',
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    },
  ];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return sse(events.map((event) => JSON.stringify(event)));
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  const chunks: StreamOutput[] = [];
  for await (const chunk of provider.chatStream([{ role: 'user', content: 'hi' }], null, 64))
    chunks.push(chunk);
  assert.equal(seen[0]?.url, 'https://example.test/v1/responses');
  const body = JSON.parse(String(seen[0]?.init.body));
  assert.equal(body.stream, true);
  assert.equal(body.max_output_tokens, 64);
  assert.equal(chunks.map((chunk) => chunk.delta.content ?? '').join(''), 'hello');
  const calls = chunks.flatMap((chunk) => chunk.delta.tool_calls ?? []);
  assert.equal(calls[0]?.id, 'call_9');
  assert.equal(calls[0]?.function?.arguments, '{"path":"a"}');
  const last = chunks.at(-1);
  assert.deepEqual(last?.usage, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
});

function responsesAnswer(usage: unknown = { input_tokens: 3, output_tokens: 2 }): Response {
  return json({
    id: 'resp_1',
    created_at: 123,
    model: 'gpt-5',
    status: 'completed',
    output: [
      {
        type: 'message',
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }],
      },
    ],
    usage,
  });
}

test('responses keys the prompt cache from the provider row and sorts its tools', async () => {
  type Body = {
    prompt_cache_key?: string;
    store?: boolean;
    include?: string[];
    tools?: { name?: string }[];
  };
  const bodies: Body[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return responsesAnswer({
      input_tokens: 10,
      output_tokens: 2,
      input_tokens_details: { cached_tokens: 6 },
    });
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  const tools = [
    { type: 'function' as const, function: { name: 'b' } },
    { type: 'function' as const, function: { name: 'a' } },
  ];
  const first = [
    { role: 'system' as const, content: 'policy' },
    { role: 'user' as const, content: 'go' },
  ];
  const out = await provider.chat(first, tools);
  await provider.chat(
    [
      ...first,
      { role: 'assistant' as const, content: 'ok' },
      { role: 'user' as const, content: 'more' },
    ],
    [...tools].reverse(),
  );
  await provider.chat(
    [
      { role: 'system' as const, content: 'another policy' },
      { role: 'user' as const, content: 'go' },
    ],
    tools,
  );
  assert.match(bodies[0]?.prompt_cache_key ?? '', /^na-[0-9a-f]{32}$/);
  assert.equal(
    bodies[1]?.prompt_cache_key,
    bodies[0]?.prompt_cache_key,
    'the provider row hash stays the same as the transcript grows',
  );
  assert.equal(
    bodies[2]?.prompt_cache_key,
    bodies[0]?.prompt_cache_key,
    'and does not depend on the system block',
  );
  const other = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5b',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  await other.chat(first, tools);
  assert.notEqual(
    bodies[3]?.prompt_cache_key,
    bodies[0]?.prompt_cache_key,
    'another provider row hashes to another key',
  );
  assert.deepEqual(
    bodies[0]?.tools?.map((tool) => tool.name),
    ['a', 'b'],
    'tool order is byte-stable whatever order the caller supplied',
  );
  assert.deepEqual(
    bodies[1]?.tools?.map((tool) => tool.name),
    ['a', 'b'],
    'and stays stable on the next round',
  );
  assert.equal(bodies[0]?.store, false, 'stateless requests do not rely on server-stored items');
  assert.equal(
    'prompt_cache_retention' in (bodies[0] ?? {}),
    false,
    'retention is left to the upstream default',
  );
  assert.deepEqual(bodies[0]?.include, ['reasoning.encrypted_content']);
  assert.deepEqual(out.usage, {
    prompt_tokens: 10,
    completion_tokens: 2,
    total_tokens: 12,
    cached_tokens: 6,
  });
});

test('responses replays reasoning inline with encrypted content, not as a stored item', async () => {
  type Body = { input?: Record<string, unknown>[]; store?: boolean; include?: string[] };
  const bodies: Body[] = [];
  const answers = [
    json({
      id: 'resp_r1',
      created_at: 123,
      model: 'gpt-5',
      status: 'completed',
      output: [
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'thinking' }],
          encrypted_content: 'enc-abc',
        },
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'output_text', text: '333', annotations: [] }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 30, input_tokens_details: { cached_tokens: 8 } },
    }),
    responsesAnswer(),
  ];
  let call = 0;
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return answers[call++] ?? responsesAnswer();
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
      thinking_effort: 'low',
    },
    fetcher,
  );
  const first = [
    { role: 'system' as const, content: 'policy' },
    { role: 'user' as const, content: '17*23?' },
  ];
  const r1 = await provider.chat(first, null, 64);
  assert.equal(r1.message.content, '333');
  assert.equal(r1.message.reasoning_content, 'thinking');
  const state = r1.message.provider_state;
  assert.ok(state, 'the reasoning part is kept as provider state');
  assert.equal(state?.v, 2);
  assert.equal('message' in state, false, 'the SDK message is rebuilt, not stored again');
  assert.equal('source' in state, false, 'the route is folded into the digest');
  assert.match(String(state?.d), /^[0-9a-f]{32}$/);
  const savedState = JSON.stringify(state);
  assert.doesNotMatch(savedState, /"text":"thinking"/, 'reasoning text is not duplicated');
  assert.doesNotMatch(savedState, /"text":"333"/, 'the answer text is not duplicated');
  assert.match(savedState, /enc-abc/, 'only the opaque encrypted reasoning is kept');
  await provider.chat(
    [
      ...first,
      {
        role: 'assistant' as const,
        content: r1.message.content ?? '333',
        ...(r1.message.reasoning_content !== undefined && {
          reasoning_content: r1.message.reasoning_content,
        }),
        ...(state !== undefined && { provider_state: state }),
      },
      { role: 'user' as const, content: 'double it' },
    ],
    null,
    64,
  );
  assert.equal(bodies[0]?.store, false, 'store is false so nothing depends on server-side storage');
  assert.deepEqual(
    bodies[0]?.include,
    ['reasoning.encrypted_content'],
    'encrypted reasoning is requested so it can be replayed statelessly',
  );
  const replay = bodies[1]?.input ?? [];
  assert.equal(
    replay.some((item) => item.type === 'item_reference'),
    false,
    'replayed items are inline, never item references into an empty store',
  );
  const reasoning = replay.find((item) => item.type === 'reasoning');
  assert.deepEqual(reasoning, {
    type: 'reasoning',
    id: 'rs_1',
    encrypted_content: 'enc-abc',
    summary: [{ type: 'summary_text', text: 'thinking' }],
  });
  assert.ok(
    replay.some((item) => item.role === 'assistant' && item.content === '333'),
    'the assistant text is replayed inline too',
  );
});

test('compact provider state keeps only opaque part options and rebuilds tool calls', async () => {
  type Body = { input?: Record<string, unknown>[] };
  const bodies: Body[] = [];
  const long = 'needle'.repeat(20);
  const answers = [
    json({
      id: 'resp_t1',
      created_at: 123,
      model: 'gpt-5',
      status: 'completed',
      output: [
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'thinking' }],
          encrypted_content: 'enc-abc',
        },
        {
          type: 'message',
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'checking', annotations: [] }],
        },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'lookup',
          arguments: JSON.stringify({ q: long }),
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    responsesAnswer(),
  ];
  let call = 0;
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
      thinking_effort: 'low',
    },
    (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Body);
      return answers[call++] ?? responsesAnswer();
    }) as typeof fetch,
  );
  const tools = [{ type: 'function' as const, function: { name: 'lookup' } }];
  const first = { role: 'user' as const, content: 'hi' };
  const r1 = await provider.chat([first], tools);
  const state = r1.message.provider_state;
  assert.equal(state?.v, 2);
  const saved = JSON.stringify(state);
  assert.doesNotMatch(saved, /needle/, 'tool arguments are not duplicated in the state');
  assert.doesNotMatch(saved, /lookup/, 'the tool name is not duplicated in the state');
  assert.doesNotMatch(saved, /"text":"checking"/, 'the answer text is not duplicated in the state');
  assert.match(saved, /fc_1/, 'the opaque part option survives');
  await provider.chat(
    [
      first,
      {
        role: 'assistant' as const,
        content: r1.message.content ?? '',
        ...(r1.message.reasoning_content !== undefined && {
          reasoning_content: r1.message.reasoning_content,
        }),
        ...(r1.message.tool_calls !== undefined && { tool_calls: r1.message.tool_calls }),
        ...(state !== undefined && { provider_state: state }),
      },
      { role: 'tool' as const, tool_call_id: 'call_1', content: 'found' },
      { role: 'user' as const, content: 'go on' },
    ],
    tools,
  );
  const input = bodies[1]?.input ?? [];
  assert.equal(
    input.some((item) => item.type === 'item_reference'),
    false,
    'replayed items are inline, never item references',
  );
  assert.deepEqual(
    input.find((item) => item.type === 'reasoning'),
    {
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'enc-abc',
      summary: [{ type: 'summary_text', text: 'thinking' }],
    },
  );
  const callItem = input.find((item) => item.type === 'function_call');
  assert.equal(callItem?.call_id, 'call_1');
  assert.equal(callItem?.name, 'lookup');
  assert.equal(callItem?.arguments, JSON.stringify({ q: long }));
});

test('legacy full-message provider state still replays inline', async () => {
  type Body = { input?: Record<string, unknown>[] };
  const bodies: Body[] = [];
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
    },
    (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Body);
      return responsesAnswer();
    }) as typeof fetch,
  );
  const source = createHash('sha256')
    .update(JSON.stringify(['', 'responses', 'https://example.test/v1', undefined, 'gpt-5']))
    .digest('hex');
  const digest = createHash('sha256')
    .update(JSON.stringify(['old', 'old-thought', []]))
    .digest('hex');
  await provider.chat([
    { role: 'user', content: 'q' },
    {
      role: 'assistant',
      content: 'old',
      reasoning_content: 'old-thought',
      provider_state: {
        type: 'ai-sdk',
        source,
        digest,
        message: {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'old-thought',
              providerOptions: {
                openai: { itemId: 'rs_old', reasoningEncryptedContent: 'enc-old' },
              },
            },
            { type: 'text', text: 'old', providerOptions: { openai: { itemId: 'msg_old' } } },
          ],
        },
      },
    },
    { role: 'user', content: 'next' },
  ]);
  const input = bodies[0]?.input ?? [];
  assert.equal(
    input.some((item) => item.type === 'item_reference'),
    false,
  );
  assert.deepEqual(
    input.find((item) => item.type === 'reasoning'),
    {
      type: 'reasoning',
      id: 'rs_old',
      encrypted_content: 'enc-old',
      summary: [{ type: 'summary_text', text: 'old-thought' }],
    },
  );
});

test('responses ignores legacy row cache controls and hashes the key from the row', async () => {
  const seen: Seen[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return responsesAnswer();
  }) as typeof fetch;
  const row = {
    type: 'responses',
    api_key: 'sk-test',
    model_name: 'gpt-5',
    base_url: 'https://example.test/v1',
    prompt_cache_key: 'conversation-1',
    store: true,
    prompt_cache_retention: '24h',
  };
  const provider = buildProvider(row, fetcher);
  await provider.chat([{ role: 'user', content: 'hi' }]);
  const body = JSON.parse(String(seen[0]?.init.body));
  assert.match(body.prompt_cache_key, /^na-[0-9a-f]{32}$/);
  assert.notEqual(body.prompt_cache_key, 'conversation-1');
  assert.equal(body.store, false, 'store is fixed false, not taken from the row');
  assert.equal('prompt_cache_retention' in body, false);
  const saved = provider.dump();
  assert.equal('prompt_cache_key' in saved, false, 'the row stores no cache key override');
  assert.equal('store' in saved, false, 'the row stores no store switch');
  assert.equal('prompt_cache_retention' in saved, false, 'the row stores no retention');
});

test('responses stream reports cached prompt tokens in the closing usage', async () => {
  const events = [
    { type: 'response.created', response: { id: 'resp_3', created_at: 123, model: 'gpt-5' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'm1', role: 'assistant', content: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: 'm1',
      content_index: 0,
      output_index: 0,
      delta: 'hi',
    },
    {
      type: 'response.completed',
      response: {
        id: 'resp_3',
        created_at: 123,
        model: 'gpt-5',
        usage: {
          input_tokens: 8,
          output_tokens: 1,
          input_tokens_details: { cached_tokens: 5 },
        },
      },
    },
  ];
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
    },
    (async () => sse(events.map((event) => JSON.stringify(event)))) as typeof fetch,
  );
  const chunks: StreamOutput[] = [];
  for await (const chunk of provider.chatStream([{ role: 'user', content: 'hi' }]))
    chunks.push(chunk);
  assert.deepEqual(chunks.at(-1)?.usage, {
    prompt_tokens: 8,
    completion_tokens: 1,
    total_tokens: 9,
    cached_tokens: 5,
  });
});

test('chat completions replay reasoning_content and report cached tokens, like Responses', async () => {
  type Body = {
    messages?: { role?: string; content?: unknown; reasoning_content?: string }[];
    store?: boolean;
    include?: string[];
    prompt_cache_key?: string;
  };
  const bodies: Body[] = [];
  const answers = [
    json({
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '333', reasoning_content: 'thinking' },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 9,
        total_tokens: 21,
        prompt_tokens_details: { cached_tokens: 7 },
        completion_tokens_details: { reasoning_tokens: 4 },
      },
    }),
    json({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: null }),
    json({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: null }),
  ];
  let call = 0;
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Body);
    return answers[call++] ?? answers[1];
  }) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'openai',
      api_key: 'sk-test',
      model_name: 'gpt-test',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  const first = [
    { role: 'system' as const, content: 'policy' },
    { role: 'user' as const, content: '17*23?' },
  ];
  const r1 = await provider.chat(first, null, 64);
  assert.equal(r1.message.content, '333');
  assert.equal(r1.message.reasoning_content, 'thinking');
  assert.equal(r1.usage?.cached_tokens, 7);
  assert.equal('store' in (bodies[0] ?? {}), false, 'chat completions has no store field');
  assert.equal('include' in (bodies[0] ?? {}), false);
  assert.equal('prompt_cache_key' in (bodies[0] ?? {}), false);
  assert.ok(r1.message.provider_state, 'the SDK parts, including reasoning, are kept');
  const history = [
    ...first,
    {
      role: 'assistant' as const,
      content: r1.message.content ?? '333',
      ...(r1.message.reasoning_content !== undefined && {
        reasoning_content: r1.message.reasoning_content,
      }),
      ...(r1.message.provider_state !== undefined && {
        provider_state: r1.message.provider_state,
      }),
    },
    { role: 'user' as const, content: 'double it' },
  ];
  await provider.chat(history, null, 64);
  assert.equal(
    bodies[1]?.messages?.at(-2)?.reasoning_content,
    'thinking',
    'unchanged history replays the saved SDK parts',
  );
  const rebuilt = [
    ...first,
    { role: 'assistant' as const, content: '333', reasoning_content: 'thinking' },
    { role: 'user' as const, content: 'double it' },
  ];
  await provider.chat(rebuilt, null, 64);
  assert.equal(
    bodies[2]?.messages?.at(-2)?.reasoning_content,
    undefined,
    'public reasoning_content is never forwarded without matching provider_state',
  );
});

test('a gateway that buries its own message in the error body still reaches the caller', async () => {
  const fetcher = (async () =>
    new Response(
      JSON.stringify({
        error: {
          code: '400',
          message: 'Request Error',
          param: JSON.stringify({
            error: {
              message: 'One of "input" or "previous_response_id" must be provided.',
              code: 'missing_required_parameter',
            },
          }),
          type: '',
        },
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req_abc' },
      },
    )) as typeof fetch;
  const provider = buildProvider(
    {
      type: 'responses',
      api_key: 'sk-test',
      model_name: 'gpt-5',
      base_url: 'https://example.test/v1',
    },
    fetcher,
  );
  provider.policy = { ...provider.policy, attempts: 1 };
  await assert.rejects(
    provider.chat([{ role: 'user', content: 'hi' }], null, 16),
    (error: ProviderCallError) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /Request Error/);
      assert.match(error.message, /must be provided/);
      assert.match(error.message, /missing_required_parameter/);
      assert.match(error.message, /request_id=req_abc/);
      return true;
    },
  );
});

type Seen = { url: string; init: RequestInit };

/** A chat-completions stream of `contents`, as the endpoint sends it. */
function chatStreamOf(contents: string[]): Response {
  const events = contents.map((content) =>
    JSON.stringify({ choices: [{ index: 0, delta: { content } }] }),
  );
  events.push(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  const usage = JSON.stringify({
    choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const body = [...events, usage].map((event) => `data: ${event}\n\n`).join('');
  return new Response(`${body}data: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** A stream whose body carries one chunk and then breaks, the way a dropped connection does. */
function streamThatDiesAfterOneChunk(): Response {
  const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'he' } }] })}\n\n`;
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(chunk));
      // A tick, so the reader takes the chunk before the socket goes away: `error` after an
      // `enqueue` throws the queued bytes away, and this stream has to deliver one first.
      await new Promise((resolve) => setTimeout(resolve, 5));
      controller.error(new TypeError('terminated'));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A fetcher whose socket never opens; the real reason lives in `cause`, as undici puts it there. */
function unreachableFetcher(calls: { count: number }): typeof fetch {
  return (async () => {
    calls.count += 1;
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    throw new TypeError('fetch failed', { cause });
  }) as typeof fetch;
}

function withoutPauses(): () => void {
  const pause = retryPause.for;
  retryPause.for = async () => {};
  return () => {
    retryPause.for = pause;
  };
}

const ROW = {
  type: 'openai',
  api_key: 'sk-test',
  model_name: 'gpt-test',
  base_url: 'https://example.test/v1',
};
/** One answer carrying `status`, with the body a gateway would send, counted per call. */
function statusFetcher(
  status: number,
  body: unknown,
  calls: { count: number },
  headers: Record<string, string> = {},
): typeof fetch {
  return (async () => {
    calls.count += 1;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }) as typeof fetch;
}

/** Every status the request asked to retry, and the kind its failure is finally reported as. */
const RETRIED_STATUSES: Array<[number, string]> = [
  [400, 'http'],
  [401, 'http'],
  [403, 'http'],
  [404, 'http'],
  [408, 'http'],
  [409, 'http'],
  [425, 'http'],
  [429, 'rate_limit'],
  [500, 'server'],
  [502, 'server'],
  [503, 'server'],
  [529, 'server'],
];

type PolicyChange = {
  attempts?: number;
  backoffSeconds?: number;
  maxDelaySeconds?: number;
  random?: () => number;
  excludedStatuses?: Iterable<number>;
};

/** Run `work` under a policy a deployment could configure, then put the shared policy back. */
async function withPolicy(change: PolicyChange, work: () => Promise<void>): Promise<void> {
  const before: RetryPolicy = { ...retryPolicy, excludedStatuses: retryPolicy.excludedStatuses };
  retryPolicy.attempts = change.attempts ?? before.attempts;
  retryPolicy.backoffSeconds = change.backoffSeconds ?? before.backoffSeconds;
  retryPolicy.maxDelaySeconds = change.maxDelaySeconds ?? before.maxDelaySeconds;
  retryPolicy.random = change.random ?? before.random;
  if (change.excludedStatuses !== undefined)
    retryPolicy.excludedStatuses = new Set(change.excludedStatuses);
  try {
    await work();
  } finally {
    retryPolicy.attempts = before.attempts;
    retryPolicy.backoffSeconds = before.backoffSeconds;
    retryPolicy.maxDelaySeconds = before.maxDelaySeconds;
    retryPolicy.random = before.random;
    retryPolicy.excludedStatuses = before.excludedStatuses;
  }
}

/** Replace the pause with a recorder: the wait is asserted, never slept through. */
function recordedPauses(waits: number[]): () => void {
  const pause = retryPause.for;
  retryPause.for = async (seconds: number) => {
    waits.push(seconds);
  };
  return () => {
    retryPause.for = pause;
  };
}

test('a connection that dropped is retried, and the answer still arrives', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      if (calls.count < 3) throw new TypeError('fetch failed');
      return json({ choices: [{ message: { role: 'assistant', content: 'hello' } }] });
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher);

    const out = await provider.chat([{ role: 'user', content: 'hi' }]);

    assert.equal(calls.count, 3);
    assert.equal(out.message.content, 'hello');
  } finally {
    restore();
  }
});

test('a connection that never comes back names the provider, the host and the attempts', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const provider = buildProvider(ROW, unreachableFetcher(calls), 'work');

    await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
      assert.ok(error instanceof UnreachableError);
      // The bare "Connection error." the SDK writes is not an answer anybody can act on.
      assert.match(
        error.message,
        new RegExp(
          `^provider "work" cannot reach the model endpoint example[.]test after ${RETRY_ATTEMPTS} attempts: `,
        ),
      );
      assert.match(error.message, /UND_ERR_CONNECT_TIMEOUT/);
      return true;
    });
    assert.equal(calls.count, RETRY_ATTEMPTS);
  } finally {
    restore();
  }
});

test('every HTTP failure is retried by default, and the spent policy says so once', async () => {
  const restore = withoutPauses();
  try {
    for (const [status, kind] of RETRIED_STATUSES) {
      const calls = { count: 0 };
      const provider = buildProvider(
        ROW,
        statusFetcher(status, { error: { message: `the endpoint said ${status}` } }, calls),
        'work',
      );

      await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
        assert.ok(error instanceof ProviderCallError, `${status}: wrapped`);
        assert.equal(error.provider, 'work', `${status}: provider`);
        assert.equal(error.host, 'example.test', `${status}: host`);
        assert.equal(error.status, status, `${status}: status`);
        assert.equal(error.kind, kind, `${status}: kind`);
        assert.equal(error.attempts, RETRY_ATTEMPTS, `${status}: attempts`);
        return true;
      });
      assert.equal(calls.count, RETRY_ATTEMPTS, `${status}: attempts made`);
    }
  } finally {
    restore();
  }
});

test('a status is skipped only when the deployment excluded it, never quietly', async () => {
  const restore = withoutPauses();
  try {
    await withPolicy({ excludedStatuses: [401, 403] }, async () => {
      for (const status of [401, 403]) {
        const calls = { count: 0 };
        const provider = buildProvider(
          ROW,
          statusFetcher(status, { error: { message: `the endpoint said ${status}` } }, calls),
          'work',
        );

        await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
          assert.ok(error instanceof ProviderCallError, `${status}: wrapped`);
          assert.equal(error.status, status, `${status}: status`);
          assert.equal(error.attempts, 1, `${status}: one attempt`);
          assert.match(error.message, /after 1 attempt:/);
          return true;
        });
        assert.equal(calls.count, 1, `${status}: sent once`);
      }
      // A status nobody excluded keeps retrying in the same run: the exclusion is per status.
      const calls = { count: 0 };
      const provider = buildProvider(
        ROW,
        statusFetcher(404, { error: { message: 'no route' } }, calls),
        'work',
      );
      await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]));
      assert.equal(calls.count, RETRY_ATTEMPTS);
    });
  } finally {
    restore();
  }
});

test('a 429 with Retry-After waits exactly what the endpoint asked for', async () => {
  const waits: number[] = [];
  const restore = recordedPauses(waits);
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      if (calls.count === 1)
        return new Response(JSON.stringify({ error: { message: 'slow down' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '2' },
        });
      return json({ choices: [{ message: { role: 'assistant', content: 'hello' } }] });
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher, 'work');

    const out = await provider.chat([{ role: 'user', content: 'hi' }]);

    assert.equal(out.message.content, 'hello');
    assert.equal(calls.count, 2);
    assert.deepEqual(waits, [2], 'the header wins over the computed backoff');
  } finally {
    restore();
  }
});

test('an upstream concurrency body is retried whatever status carries it', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const busy = {
      error: {
        code: 'concurrency_limit_exceeded',
        message: 'Concurrent requests limit reached for this model',
      },
    };
    const fetcher = (async () => {
      calls.count += 1;
      if (calls.count === 1) return json(busy, 400);
      return json({ choices: [{ message: { role: 'assistant', content: 'hello' } }] });
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher, 'work');

    const out = await provider.chat([{ role: 'user', content: 'hi' }]);

    assert.equal(out.message.content, 'hello');
    assert.equal(calls.count, 2);
  } finally {
    restore();
  }
});

test('a concurrency body a gateway says in Chinese, on a 403, is retried too', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      if (calls.count === 1)
        return json({ error: { code: '403', message: '当前并发数已超出限制，请稍后重试' } }, 403);
      return json({ choices: [{ message: { role: 'assistant', content: 'hello' } }] });
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher, 'work');

    const out = await provider.chat([{ role: 'user', content: 'hi' }]);

    assert.equal(out.message.content, 'hello');
    assert.equal(calls.count, 2);
  } finally {
    restore();
  }
});

test('a concurrency slot that never frees up is reported as a rate limit, not a plain 400', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const provider = buildProvider(
      ROW,
      statusFetcher(
        400,
        { error: { code: 'concurrency_limit_exceeded', message: 'too many concurrent requests' } },
        calls,
      ),
      'work',
    );

    await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
      assert.ok(error instanceof ProviderCallError);
      assert.equal(error.kind, 'rate_limit');
      assert.equal(error.status, 400);
      assert.match(error.message, /kind=rate_limit, status=400/);
      return true;
    });
    assert.equal(calls.count, RETRY_ATTEMPTS);
  } finally {
    restore();
  }
});

test('an excluded status does not silence a concurrency answer: a wait is not a verdict', async () => {
  const restore = withoutPauses();
  try {
    await withPolicy({ excludedStatuses: [400, 429] }, async () => {
      const calls = { count: 0 };
      const provider = buildProvider(
        ROW,
        statusFetcher(400, { error: { code: 'concurrency_limit_exceeded' } }, calls),
        'work',
      );
      await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]));
      assert.equal(calls.count, RETRY_ATTEMPTS);
    });
  } finally {
    restore();
  }
});

test('the attempt ceiling is the policy, not the wire', async () => {
  const restore = withoutPauses();
  try {
    await withPolicy({ attempts: 3 }, async () => {
      const calls = { count: 0 };
      const provider = buildProvider(
        ROW,
        statusFetcher(503, { error: { message: 'busy' } }, calls),
        'work',
      );

      await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
        assert.ok(error instanceof ProviderCallError);
        assert.equal(error.attempts, 3);
        assert.match(error.message, /after 3 attempts:/);
        return true;
      });
      assert.equal(calls.count, 3);
    });
  } finally {
    restore();
  }
});

test('the backoff doubles from the base, is jittered, and is capped', () => {
  const policy: RetryPolicy = {
    attempts: 8,
    backoffSeconds: 1,
    maxDelaySeconds: 60,
    excludedStatuses: new Set(),
    random: () => 0,
  };
  assert.equal(retryDelaySeconds(1, policy), 0.5);
  assert.equal(retryDelaySeconds(2, policy), 1);
  assert.equal(retryDelaySeconds(3, policy), 2);
  assert.equal(retryDelaySeconds(4, policy), 4);
  const longest: RetryPolicy = { ...policy, random: () => 1 };
  assert.equal(retryDelaySeconds(1, longest), 1);
  assert.equal(retryDelaySeconds(5, longest), 16);
  assert.equal(retryDelaySeconds(20, longest), 60, 'never longer than the cap');
  assert.equal(retryDelaySeconds(20, policy), 30, 'the jittered wait respects the cap too');
});

test('a stream that cannot connect is retried until its first chunk', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      if (calls.count === 1) throw new TypeError('fetch failed');
      return chatStreamOf(['he', 'llo']);
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher);

    const contents: string[] = [];
    for await (const chunk of provider.chatStream([{ role: 'user', content: 'hi' }])) {
      if (typeof chunk.delta.content === 'string') contents.push(chunk.delta.content);
    }

    assert.equal(calls.count, 2);
    assert.deepEqual(contents, ['he', 'llo']);
  } finally {
    restore();
  }
});

test('a stream refused with a status before its first chunk is retried', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      if (calls.count === 1) return json({ error: { message: 'busy' } }, 503);
      return chatStreamOf(['he', 'llo']);
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher);

    const contents: string[] = [];
    for await (const chunk of provider.chatStream([{ role: 'user', content: 'hi' }])) {
      if (typeof chunk.delta.content === 'string') contents.push(chunk.delta.content);
    }

    assert.equal(calls.count, 2);
    assert.deepEqual(contents, ['he', 'llo']);
  } finally {
    restore();
  }
});

test('a stream that broke after a chunk is not retried and says where it broke', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      return streamThatDiesAfterOneChunk();
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher, 'work');

    const seen: unknown[] = [];
    await assert.rejects(
      (async () => {
        for await (const chunk of provider.chatStream([{ role: 'user', content: 'hi' }]))
          seen.push(chunk.delta.content);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof UnreachableError);
        assert.equal(error.streamStarted, true);
        assert.match(
          error.message,
          /^provider "work" failed while streaming from the model endpoint example[.]test after 1 attempt: /,
        );
        return true;
      },
    );
    // The part already read is out; a retry would repeat it, so the stream fails instead.
    assert.deepEqual(seen, ['he']);
    assert.equal(calls.count, 1);
  } finally {
    restore();
  }
});

test('an upstream 429 is retried, then reported with kind, status and the original type', async () => {
  const restore = withoutPauses();
  try {
    const calls = { count: 0 };
    const fetcher = (async () => {
      calls.count += 1;
      return new Response('{"error":{"message":"slow down"}}', {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    }) as typeof fetch;
    const provider = buildProvider(ROW, fetcher, 'work');

    await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
      assert.ok(error instanceof ProviderCallError);
      assert.equal(error.kind, 'rate_limit');
      assert.equal(error.status, 429);
      assert.match(error.message, /after 8 attempts:/);
      assert.match(error.message, /RateLimitError|429/);
      assert.match(error.message, /kind=rate_limit, status=429/);
      return true;
    });
    assert.equal(calls.count, RETRY_ATTEMPTS);
  } finally {
    restore();
  }
});

test('a parsed Retry-After survives to the retry wait', () => {
  assert.equal(retryAfterMsOf(new HttpError(429, 'wait', 2_500)), 2_500);
  assert.equal(
    retryAfterMsOf(
      Object.assign(new Error('rate limited'), {
        headers: new Headers({ 'retry-after': '3' }),
      }),
    ),
    3_000,
  );
});

test('a cancelled request is not retried and is not called a connection failure', async () => {
  const calls = { count: 0 };
  const fetcher = (async () => {
    calls.count += 1;
    const aborted = new Error('This operation was aborted');
    aborted.name = 'AbortError';
    throw aborted;
  }) as typeof fetch;
  const provider = buildProvider(ROW, fetcher, 'work');

  await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error: unknown) => {
    // The SDK wraps the abort in its own connection error; the cancel in the chain is what says
    // not to retry, and it is not a host that could not be reached either.
    assert.ok(!(error instanceof UnreachableError));
    assert.ok(error instanceof ProviderCallError);
    assert.equal(error.kind, 'aborted');
    return true;
  });
  assert.equal(calls.count, 1);
});

test('a cancel that lands while the request waits sends no second request', async () => {
  const controller = new AbortController();
  const pause = retryPause.for;
  retryPause.for = async () => {
    controller.abort();
  };
  try {
    const calls = { count: 0 };
    const provider = buildProvider(ROW, unreachableFetcher(calls), 'work');

    await assert.rejects(
      (async () => {
        for await (const chunk of provider.chatStream(
          [{ role: 'user', content: 'hi' }],
          null,
          null,
          controller.signal,
        ))
          assert.fail(`no chunk should arrive on a cancelled stream: ${JSON.stringify(chunk)}`);
      })(),
      (error: unknown) => {
        assert.ok(error instanceof ProviderCallError);
        assert.equal(error.kind, 'aborted');
        assert.equal(error.attempts, 1);
        return true;
      },
    );
    assert.equal(calls.count, 1);
  } finally {
    retryPause.for = pause;
  }
});

test('the retry environment is read once, and ranges and classes are understood', () => {
  const source = new URL('../src/providers/base.ts', import.meta.url).href;
  const read = (env: Record<string, string>, body: string): string =>
    // The child imports `base.ts` itself, and that file imports its neighbours the way tsc
    // writes them (`./wellformed.js`). The suite's own loader answers that case, so the child
    // gets the same loader; without it one new module fails this test instead of the code.
    execFileSync(
      process.execPath,
      [
        '--import',
        new URL('./ts-resolve.mjs', import.meta.url).href,
        '--input-type=module',
        '-e',
        body.replace('SOURCE', source),
      ],
      {
        env: { ...process.env, NODE_AGENT_MODEL_NO_RETRY_STATUSES: '', ...env },
        encoding: 'utf8',
      },
    ).trim();

  assert.equal(
    read(
      { NODE_AGENT_MODEL_NO_RETRY_STATUSES: '401,403,400-402' },
      'import { RETRY_EXCLUDED_STATUSES } from "SOURCE";\n' +
        'console.log([...RETRY_EXCLUDED_STATUSES].sort((a, b) => a - b).join(","));',
    ),
    '400,401,402,403',
  );
  assert.equal(
    read(
      {
        NODE_AGENT_MODEL_ATTEMPTS: '3',
        NODE_AGENT_MODEL_BACKOFF: '2',
        NODE_AGENT_MODEL_MAX_DELAY: '5',
      },
      'import { retryPolicy } from "SOURCE";\n' +
        'console.log([retryPolicy.attempts, retryPolicy.backoffSeconds, retryPolicy.maxDelaySeconds].join(","));',
    ),
    '3,2,5',
  );
});

test('Anthropic thinking stays private on OpenAI and DeepSeek tool continuations', async () => {
  const config = { api_key: 'key', model_name: 'test' };
  const anthropic = buildProvider({ ...config, type: 'anthropic' }, async () =>
    json({
      type: 'message',
      role: 'assistant',
      model: 'claude',
      id: 'msg',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'secret-plan', signature: 'private-signature' },
        { type: 'text', text: 'visible' },
        { type: 'tool_use', id: 'call1', name: 'lookup', input: {} },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  );
  const user = { role: 'user' as const, content: 'request' };
  const { message } = await anthropic.chat([user]);
  assert.equal(message.provider_state?.type, 'ai-sdk');
  assert.equal(message.reasoning_content, 'secret-plan');
  const history = [
    user,
    { ...message, provider_options: { private: 'private-options' } },
    { role: 'tool' as const, tool_call_id: 'call1', content: 'found' },
  ];
  const before = structuredClone(history);
  for (const type of ['openai', 'deepseek']) {
    let body = '';
    const provider = buildProvider(
      { ...config, type, base_url: 'https://mock.test/v1' },
      async (_, init) => {
        body = String(init?.body);
        return json({
          choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
        });
      },
    );
    await provider.chat(history);
    assert.doesNotMatch(body, /secret-plan|private-|provider_state|provider_options/);
    const sent = JSON.parse(body).messages;
    assert.equal(sent[1].content, 'visible');
    assert.equal(sent[1].tool_calls[0].id, sent[2].tool_call_id);
    assert.equal(sent[1].reasoning_content, type === 'deepseek' ? '' : undefined);
  }
  assert.deepEqual(history, before);
});

test('legacy untyped Anthropic state never reaches migrated OpenAI or DeepSeek', async () => {
  const history = [
    { role: 'user' as const, content: 'start' },
    {
      role: 'assistant' as const,
      content: 'public answer',
      reasoning_content: 'secret-plan',
      provider_state: {
        prefix_hash: 'old-hash',
        content_hash: 'old-content',
        content: [{ type: 'thinking', thinking: 'secret-plan', signature: 'secret-signature' }],
      },
    },
    { role: 'user' as const, content: 'continue' },
  ];
  const before = structuredClone(history);
  for (const type of ['openai', 'deepseek']) {
    let body = '';
    const provider = buildProvider({ type, api_key: 'k', model_name: 'test' }, async (_, init) => {
      body = String(init?.body);
      return json({
        choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      });
    });
    await provider.chat(history);
    assert.match(body, /public answer/);
    assert.doesNotMatch(body, /secret-plan|secret-signature|provider_state|old-hash/);
  }
  assert.deepEqual(history, before);
});

test('legacy provider rows map to explicit SDK adapters without changing custom hosts', () => {
  for (const [type, upstream] of Object.entries({
    openai: 'openai-compatible',
    anthropic: 'anthropic',
    claude: 'anthropic',
    deepseek: 'deepseek',
    responses: 'responses',
  })) {
    const fields = {
      base_url: 'https://custom.test/v1',
      api_key: 'k',
      model_name: 'm',
      timeout: 45,
      thinking_effort: 'low',
    };
    const provider = buildProvider({ ...fields, type }, fetch);
    assert.ok(provider instanceof AiSdkProvider);
    const saved = provider.dump();
    assert.equal(saved.type, 'ai-sdk');
    assert.equal(saved.upstream, upstream);
    for (const [key, value] of Object.entries(fields)) assert.equal(saved[key], value);
  }
});
