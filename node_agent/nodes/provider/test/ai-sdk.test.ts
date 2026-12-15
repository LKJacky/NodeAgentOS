import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AiSdkProvider,
  buildProvider,
  ProviderCallError,
  type ToolSpec,
} from '../src/providers/index.ts';

const row = { type: 'ai-sdk', model_name: 'vendor/model', api_key: 'row-key' };
const tools: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'lookup',
      parameters: { type: 'object', properties: { id: { type: 'number' } } },
    },
  },
];
const usage = { inputTokens: { total: 5 }, outputTokens: { total: 3 } };
const finishReason = { unified: 'stop', raw: 'stop' };
const call = { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: '{"id":1}' };
const expectedCall = {
  id: 'c1',
  type: 'function',
  function: { name: 'lookup', arguments: '{"id":1}' },
};
const expectedUsage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };

test('AI SDK: row credentials, prompt, tool round trip, reasoning and usage', async () => {
  let seen;
  const provider = buildProvider(
    { ...row, upstream: 'gateway', base_url: 'https://example.test/gw', thinking_effort: 'low' },
    async (url, init) => {
      seen = { url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return Response.json({
        content: [{ type: 'reasoning', text: 'plan' }, { type: 'text', text: 'answer' }, call],
        finishReason,
        usage,
      });
    },
  );
  const out = await provider.chat(
    [
      { role: 'user', content: 'question' },
      { role: 'assistant', tool_calls: [{ ...expectedCall, id: 'old' }] },
      { role: 'tool', tool_call_id: 'old', content: 'found' },
    ],
    tools,
    42,
  );
  assert.equal(seen.url, 'https://example.test/gw/language-model');
  assert.equal(seen.headers.get('authorization'), 'Bearer row-key');
  assert.equal(seen.headers.get('ai-language-model-id'), row.model_name);
  assert.equal(seen.body.maxOutputTokens, 42);
  assert.equal(seen.body.reasoning, 'low');
  assert.equal(seen.body.tools[0].name, 'lookup');
  assert.equal(seen.body.prompt[2].content[0].toolName, 'lookup');
  assert.equal(out.message.provider_state?.type, 'ai-sdk');
  assert.deepEqual(out.message, {
    provider_state: out.message.provider_state,
    role: 'assistant',
    content: 'answer',
    reasoning_content: 'plan',
    tool_calls: [expectedCall],
  });
  assert.deepEqual(out.usage, expectedUsage);
});

test('AI SDK: malformed historical tool arguments do not break the next round', async () => {
  let seen: { prompt: Array<{ content?: unknown }> } | undefined;
  const provider = buildProvider(row, async (_url, init) => {
    seen = JSON.parse(String(init?.body));
    return Response.json({ content: [{ type: 'text', text: 'recovered' }], finishReason, usage });
  });
  const bad = {
    id: 'bad',
    type: 'function',
    function: { name: 'lookup', arguments: '{"node": computer, "tool": "shell"}' },
  };
  const out = await provider.chat(
    [
      { role: 'user', content: 'continue' },
      { role: 'assistant', tool_calls: [bad] },
      { role: 'tool', tool_call_id: 'bad', content: 'arguments are not valid JSON: ...' },
    ],
    tools,
  );
  assert.equal(out.message.content, 'recovered');
  const assistant = seen?.prompt.find((message) =>
    Array.isArray(message.content)
      ? message.content.some((part) => (part as { type?: unknown }).type === 'tool-call')
      : false,
  );
  const toolCall = (
    assistant?.content as Array<{ type?: unknown; toolName?: unknown; input?: unknown }>
  ).find((part) => part.type === 'tool-call');
  assert.equal(toolCall?.toolName, 'lookup');
  assert.deepEqual(toolCall?.input, {});
});

test('AI SDK: streamed deltas and tool call emitted once', async () => {
  const frames = [
    { type: 'stream-start', warnings: [] },
    { type: 'reasoning-start', id: 'r' },
    { type: 'reasoning-delta', id: 'r', delta: 'plan' },
    { type: 'reasoning-end', id: 'r' },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'answer' },
    { type: 'text-end', id: 't' },
    call,
    { type: 'finish', finishReason, usage },
  ];
  const provider = buildProvider(
    row,
    async () =>
      new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      }),
  );
  const chunks = await Array.fromAsync(
    provider.chatStream([{ role: 'user', content: 'hi' }], tools),
  );
  assert.equal(chunks.at(-1)?.provider_state?.type, 'ai-sdk');
  assert.deepEqual(chunks, [
    { delta: { reasoning_content: 'plan' } },
    { delta: { content: 'answer' } },
    { delta: { tool_calls: [{ ...expectedCall, index: 0 }] } },
    {
      delta: {},
      usage: expectedUsage,
      finish_reason: 'stop',
      provider_state: chunks.at(-1)?.provider_state,
    },
  ]);
});

test('AI SDK: blank row never borrows environment credentials', async () => {
  let requests = 0;
  const provider = buildProvider({ ...row, api_key: null }, async () => {
    requests++;
    return Response.json({});
  });
  await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]));
  assert.equal(requests, 0);
  assert.throws(() => buildProvider({ ...row, extra_body: { foo: true } }, fetch), /extra_body/);
});

test('AI SDK: the provider owns retries, never replay a partial stream', async () => {
  let attempts = 0;
  const provider = buildProvider(row, async () => {
    attempts++;
    if (attempts === 1) return Response.json({ error: { message: 'busy' } }, { status: 503 });
    const frames = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'partial' },
      { type: 'error', error: 'late failure' },
    ];
    return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  provider.policy = {
    ...provider.policy,
    attempts: 3,
    backoffSeconds: 0,
    excludedStatuses: new Set(),
  };
  const stream = provider.chatStream([{ role: 'user', content: 'hi' }]);
  assert.deepEqual((await stream.next()).value, { delta: { content: 'partial' } });
  await assert.rejects(stream.next());
  assert.equal(attempts, 2);
});

test('AI SDK: registered row maps Gateway rate limits to ProviderCallError', async () => {
  const provider = buildProvider(
    row,
    async () => Response.json({ error: { message: 'rate limited' } }, { status: 429 }),
    'tenant-model',
  );
  assert.ok(provider instanceof AiSdkProvider);
  assert.equal(provider.dump().type, 'ai-sdk');
  provider.policy = { ...provider.policy, attempts: 1 };
  await assert.rejects(provider.chat([{ role: 'user', content: 'hi' }]), (error) => {
    assert.ok(error instanceof ProviderCallError);
    assert.equal(error.provider, 'tenant-model');
    assert.equal(error.host, 'ai-gateway.vercel.sh');
    assert.equal(error.status, 429);
    assert.equal(error.kind, 'rate_limit');
    assert.equal(error.attempts, 1);
    return true;
  });
});

const message = [{ role: 'user' as const, content: 'hi' }];
test('auto uses local Chat Completions without credentials or model-name guessing', async () => {
  const urls: string[] = [];
  const provider = buildProvider(
    {
      type: 'ai-sdk',
      upstream: 'auto',
      model_name: 'deepseek/local',
      base_url: 'http://localhost:11434/v1/',
    },
    async (url, init) => {
      urls.push(String(url));
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      assert.equal(JSON.parse(String(init?.body)).model, 'deepseek/local');
      return Response.json({
        choices: [
          { index: 0, message: { role: 'assistant', content: 'local' }, finish_reason: 'stop' },
        ],
      });
    },
  );
  assert.equal((await provider.chat(message)).message.content, 'local');
  assert.deepEqual(urls, ['http://localhost:11434/v1/chat/completions']);
});

for (const [upstream, base_url, endpoint] of [
  ['auto', 'https://api.openai.com', 'https://api.openai.com/v1/chat/completions'],
  ['auto', 'https://api.anthropic.com', 'https://api.anthropic.com/v1/messages'],
  ['auto', 'https://api.deepseek.com', 'https://api.deepseek.com/chat/completions'],
  [
    'auto',
    'https://generativelanguage.googleapis.com/v1beta',
    'https://generativelanguage.googleapis.com/v1beta/models/test:generateContent',
  ],
  ['auto', 'https://proxy.test/v4/ai', 'https://proxy.test/v4/ai/language-model'],
  ['openai-compatible', 'https://proxy.test/v1beta', 'https://proxy.test/v1beta/chat/completions'],
  ['openai', null, 'https://api.openai.com/v1/chat/completions'],
  ['responses', null, 'https://api.openai.com/v1/responses'],
  ['anthropic', 'https://proxy.test/v1', 'https://proxy.test/v1/messages'],
  ['google', null, 'https://generativelanguage.googleapis.com/v1beta/models/test:generateContent'],
  ['deepseek', null, 'https://api.deepseek.com/chat/completions'],
  ['auto', null, 'https://ai-gateway.vercel.sh/v4/ai/language-model'],
  ['gateway', null, 'https://ai-gateway.vercel.sh/v4/ai/language-model'],
] as const) {
  test(`AI SDK ${upstream}: routes only to ${endpoint}`, async () => {
    const requests: string[] = [];
    const provider = buildProvider(
      { ...row, model_name: 'test', upstream, base_url },
      async (url) => {
        requests.push(String(url));
        return Response.json({ error: { message: 'denied' } }, { status: 401 });
      },
    );
    provider.policy = { ...provider.policy, attempts: 1 };
    await assert.rejects(provider.chat(message), ProviderCallError);
    assert.deepEqual(requests, [endpoint]);
    assert.equal(provider.dump().upstream, upstream);
  });
}

test('compatible requires an endpoint and rejects unknown protocols', () => {
  for (const upstream of ['openai-compatible', 'unknown'])
    assert.throws(() => buildProvider({ ...row, upstream }, fetch), /base_url|upstream/);
});

test('AI SDK compatible adapter streams local SSE without a key', async () => {
  const provider = buildProvider(
    {
      type: 'ai-sdk',
      upstream: 'openai-compatible',
      model_name: 'local',
      base_url: 'http://localhost:1234/v1',
    },
    async () => {
      const chunk = {
        choices: [
          { index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' },
        ],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  );
  const chunks = await Array.fromAsync(provider.chatStream(message));
  assert.equal(chunks.map((chunk) => chunk.delta.content).join(''), 'hello');
});

test('auto rejects an unknown host without probing', () => {
  let requests = 0;
  assert.throws(
    () =>
      buildProvider({ ...row, upstream: 'auto', base_url: 'https://unknown.test/v1' }, async () => {
        requests++;
        return Response.json({});
      }),
    /Cannot detect AI SDK upstream.*explicit/,
  );
  assert.equal(requests, 0);
});

test('legacy rows with a custom prefix still use Gateway', async () => {
  const urls: string[] = [];
  const provider = buildProvider({ ...row, base_url: 'https://custom.test/v1' }, async (url) => {
    urls.push(String(url));
    return Response.json({ content: [{ type: 'text', text: 'ok' }], finishReason, usage });
  });
  await provider.chat(message);
  assert.deepEqual(urls, ['https://custom.test/v1/language-model']);
});

test('legacy rows without URL or upstream use Gateway; explicit upstream wins over alias', () => {
  assert.equal(buildProvider(row, fetch).host, 'ai-gateway.vercel.sh');
  assert.equal(
    buildProvider({ ...row, upstream: 'auto', base_url: '  ' }, fetch).host,
    'ai-gateway.vercel.sh',
  );
  assert.equal(
    buildProvider({ ...row, ai_provider: 'google', upstream: 'anthropic' }, fetch).host,
    'api.anthropic.com',
  );
});

for (const streaming of [false, true]) {
  test(`AI SDK ${streaming ? 'stream' : 'chat'} preserves system messages in agent order`, async () => {
    const history = [
      { role: 'system', content: 'initial policy' },
      { role: 'developer', content: 'developer policy' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
      { role: 'system', content: 'continue' },
    ] as const;
    const requests: unknown[] = [];
    const provider = buildProvider(
      { ...row, upstream: 'openai-compatible', base_url: 'http://localhost:9090/v1' },
      async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push(body.messages);
        const answer = { role: 'assistant', content: 'ok' };
        const choice = { index: 0, finish_reason: 'stop' };
        if (!streaming) return Response.json({ choices: [{ ...choice, message: answer }] });
        const chunk = { choices: [{ ...choice, delta: answer }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    );
    if (streaming) {
      const chunks = await Array.fromAsync(provider.chatStream([...history]));
      assert.equal(chunks.map((chunk) => chunk.delta.content).join(''), 'ok');
    } else {
      assert.equal((await provider.chat([...history])).message.content, 'ok');
    }
    assert.deepEqual(requests, [
      history.map(({ role, content }) => ({
        role: role === 'developer' ? 'system' : role,
        content,
      })),
    ]);
  });
}

test('A → B → A replays SDK reasoning only on A and leaves tool history intact', async () => {
  const prompts: string[] = [];
  const a = buildProvider(
    row,
    async (_, init) => {
      prompts.push(String(init?.body));
      return Response.json({
        content: [
          {
            type: 'reasoning',
            text: 'private-plan',
            providerMetadata: { vendor: { signature: 'private-signature' } },
          },
          { type: 'text', text: 'visible' },
          call,
        ],
        finishReason,
        usage,
      });
    },
    'A',
  );
  const reply = await a.chat(message, tools);
  const history = JSON.parse(
    JSON.stringify([
      ...message,
      reply.message,
      { role: 'tool', tool_call_id: 'c1', content: 'found' },
    ]),
  );
  const before = structuredClone(history);
  let body = '';
  const b = buildProvider(
    { ...row, upstream: 'openai-compatible', base_url: 'https://b.test/v1' },
    async (_, init) => {
      body = String(init?.body);
      return Response.json({
        choices: [
          { index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' },
        ],
      });
    },
    'B',
  );
  const answer = await b.chat(history, tools);
  assert.doesNotMatch(body, /private-plan|private-signature|provider_state/);
  assert.match(body, /visible/);
  assert.match(body, /found/);
  assert.match(body, /lookup/);
  assert.deepEqual(history, before);
  await a.chat([...history, answer.message, ...message], tools);
  assert.match(prompts[1], /private-plan/);
  assert.match(prompts[1], /private-signature/);
  history[1].content = 'edited';
  await a.chat(history, tools);
  assert.doesNotMatch(prompts[2], /private-plan|private-signature/);
});

test('SDK history validation rejects missing, mismatched and duplicate results before fetch', async () => {
  let count = 0;
  const provider = buildProvider(row, async () => {
    count++;
    return Response.json({});
  });
  const pending = [...message, { role: 'assistant' as const, tool_calls: [expectedCall] }];
  const result = { role: 'tool' as const, tool_call_id: 'c1', content: 'found' };
  await assert.rejects(provider.chat(pending, tools), /missing-tool-result/);
  await assert.rejects(
    provider.chat([...pending, { ...result, name: 'other' }], tools),
    /tool-name-mismatch/,
  );
  await assert.rejects(
    Array.fromAsync(provider.chatStream([...pending, result, result], tools)),
    /duplicate-tool-result/,
  );
  assert.equal(count, 0);
});

test('foreign history to stream: image, consecutive notices, empty placeholders, unnamed result', async () => {
  const a = buildProvider(row, async () =>
    Response.json({ content: [{ type: 'reasoning', text: 'secret' }, call], finishReason, usage }),
  );
  const { message: reply } = await a.chat(message, tools);
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  const history = [
    { role: 'system', content: 'first' },
    { role: 'system', content: 'second' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: image } }] },
    { role: 'assistant', content: '' },
    reply,
    { role: 'tool', tool_call_id: 'c1', content: 'found' },
    { role: 'system', content: 'notice1' },
    { role: 'system', content: 'notice2' },
  ];
  const before = structuredClone(history);
  let body = '';
  const b = buildProvider(
    { ...row, upstream: 'openai-compatible', base_url: 'https://b.test/v1' },
    async (_, init) => {
      body = String(init?.body);
      const chunk = {
        choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  );
  const chunks = await Array.fromAsync(b.chatStream(history, tools));
  assert.equal(chunks.map((c) => c.delta.content).join(''), 'ok');
  const sent = JSON.parse(body).messages;
  assert.deepEqual(
    sent.map((m) => m.role),
    ['system', 'system', 'user', 'assistant', 'tool', 'system', 'system'],
  );
  assert.deepEqual(
    sent.filter((m) => m.role === 'system').map((m) => m.content),
    ['first', 'second', 'notice1', 'notice2'],
  );
  assert.equal(sent[2].content[0].image_url.url, image);
  assert.equal(sent[3].tool_calls[0].id, sent[4].tool_call_id);
  assert.doesNotMatch(body, /secret|provider_state/);
  assert.deepEqual(history, before);
  await assert.rejects(b.chat([{ role: 'assistant', content: '' }]), /empty-history/);
});

test('Anthropic adapter continues an AI SDK tool turn without replaying private state', async () => {
  const sdk = buildProvider(row, async () =>
    Response.json({
      content: [
        { type: 'reasoning', text: 'private-plan' },
        { type: 'text', text: 'visible' },
        call,
      ],
      finishReason,
      usage,
    }),
  );
  const reply = await sdk.chat(message, tools);
  assert.equal(reply.message.provider_state?.type, 'ai-sdk');
  let body = '';
  const anthropic = buildProvider({ ...row, type: 'anthropic' }, async (_, init) => {
    body = String(init?.body);
    return Response.json({
      type: 'message',
      id: 'msg_1',
      model: 'claude',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: 5, output_tokens: 1 },
    });
  });
  const result = await anthropic.chat(
    [...message, reply.message, { role: 'tool', tool_call_id: 'c1', content: 'found' }],
    tools,
  );
  assert.equal(result.message.content, 'done');
  assert.doesNotMatch(body, /private-plan|reasoning_content|provider_state|ai-sdk/);
  const turns = JSON.parse(body).messages;
  assert.equal(turns[1].content[0].text, 'visible');
  assert.deepEqual(turns[1].content[1], {
    type: 'tool_use',
    id: 'c1',
    name: 'lookup',
    input: { id: 1 },
  });
  assert.equal(turns[2].content[0].tool_use_id, 'c1');
  assert.match(JSON.stringify(turns[2].content), /found/);
});
