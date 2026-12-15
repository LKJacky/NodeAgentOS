import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveUpstream, upstreamChoices } from '../src/providers/ai-upstream.ts';
import { buildProvider, ProviderCallError, type Message } from '../src/providers/index.ts';

const history: Message[] = [
  { role: 'system', content: 'policy' },
  { role: 'developer', content: 'rules' },
  { role: 'user', content: 'task' },
  { role: 'assistant', content: 'answer' },
  { role: 'system', content: 'continue' },
];

// Exercise real SDK serialization and auth up to the injected transport. A simulated
// 401 stops the request without relying on a live provider or model subscription.
for (const { id, url } of upstreamChoices) {
  test(`AI SDK ${id}: sends agent history to the configured endpoint using only the row key`, async () => {
    const prefix = url ?? 'https://resource.example.test/v1';
    const calls: { url: URL; headers: Headers; body: string }[] = [];
    const provider = buildProvider(
      {
        type: 'ai-sdk',
        upstream: id,
        model_name: 'test',
        api_key: 'row-key',
        workspace_id: 'row-workspace',
        base_url: url ? null : prefix,
      },
      async (input, init) => {
        calls.push({
          url: new URL(input instanceof Request ? input.url : input),
          headers: new Headers(init?.headers),
          body: String(init?.body),
        });
        return Response.json({ error: { message: 'denied' } }, { status: 401 });
      },
    );
    provider.policy = { ...provider.policy, attempts: 1 };
    const denied = (err: unknown) => err instanceof ProviderCallError && err.status === 401;
    await assert.rejects(provider.chat(history), denied);
    await assert.rejects(Array.fromAsync(provider.chatStream(history)), denied);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.url.origin, new URL(prefix).origin);
      assert.ok(call.url.href.startsWith(`${prefix}/`), call.url.href);
      assert.ok([...call.headers.values()].some((v) => v === 'row-key' || v === 'Bearer row-key'));
      assert.match(call.body, /continue/);
      if (id === 'anthropic-aws')
        assert.equal(call.headers.get('anthropic-workspace-id'), 'row-workspace');
      if (id.endsWith('-completion')) assert.match(call.url.pathname, /\/completions$/);
      if (id === 'open-responses' || id === 'meta') assert.match(call.url.pathname, /\/responses$/);
    }
  });
}

test('AI SDK matches known hosts without probing; explicit modes override detection', () => {
  for (const [base_url, expected] of [
    ['https://api.mistral.ai/v1', 'mistral'],
    ['https://api.x.ai/v1', 'xai'],
    ['https://api.moonshot.cn/v1', 'moonshotai'],
    ['https://api.groq.com/openai/v1', 'groq'],
    ['https://company.openai.azure.com/openai/v1', 'azure'],
    ['https://bedrock-runtime.eu-west-1.amazonaws.com', 'amazon-bedrock'],
    ['https://api.minimax.io/anthropic/v1', 'minimax'],
  ]) {
    assert.equal(resolveUpstream({ upstream: 'auto', base_url }).protocol, expected);
    assert.equal(
      resolveUpstream({ upstream: 'openai-compatible', base_url }).protocol,
      'openai-compatible',
    );
  }
  assert.throws(
    () => resolveUpstream({ upstream: 'auto', base_url: 'https://api.groq.com.fake.test/v1' }),
    /Cannot detect/,
  );
  assert.throws(() => resolveUpstream({ upstream: 'anthropic-aws' }), /workspace_id/);
  assert.throws(() => resolveUpstream({ upstream: 'azure' }), /base_url/);
});
