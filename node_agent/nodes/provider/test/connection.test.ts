import assert from 'node:assert/strict';
import test from 'node:test';
import { connection } from '../src/providers/connection.ts';
const config = {
  upstream: 'auto',
  base_url: 'https://proxy.test/v1',
  model_name: 'demo',
  api_key: 'dummy-secret',
};
const args = { mode: 'test', discover: true, config };
test('preview and unconfirmed discovery never contact upstream', async () => {
  let calls = 0;
  const mock = async () => {
    calls++;
    return Response.json({});
  };
  for (const [base_url, protocol] of [
    ['https://api.deepseek.com', 'deepseek'],
    ['https://proxy.test/v1/responses', 'open-responses'],
    [config.base_url, null],
  ]) {
    assert.deepEqual(await connection({ mode: 'preview', config: { ...config, base_url } }, mock), {
      ok: true,
      protocol,
    });
  }
  assert.equal((await connection({ ...args, discover: false }, mock)).ok, false);
  assert.equal(calls, 0);
});
for (const status of [401, 403, 429, 500, 307, 400])
  test(`stop after HTTP ${status} without echoing upstream secrets`, async () => {
    let calls = 0;
    const result = await connection(args, async () => {
      calls++;
      return Response.json({ error: { message: config.api_key } }, { status });
    });
    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /dummy-secret/);
  });
test('discovery uses four distinct paths, no redirects and no private history', async () => {
  const requests: RequestInit[] = [];
  const paths: string[] = [];
  await connection(
    { ...args, messages: [{ role: 'user', content: 'private' }] },
    async (input, init) => {
      requests.push(init!);
      paths.push(new URL(String(input)).pathname);
      return Response.json({ error: { message: 'missing' } }, { status: 404 });
    },
  );
  assert.deepEqual(paths, [
    '/v1/chat/completions',
    '/v1/messages',
    '/v1/models/demo:generateContent',
    '/v1/responses',
  ]);
  for (const request of requests) {
    assert.equal(request.redirect, 'manual');
    assert.doesNotMatch(String(request.body), /private/);
  }
});
test('test uses saved key only for identical endpoint and stops on success', async () => {
  const headers: string[] = [];
  const mock: typeof fetch = async (_, init) => {
    headers.push(new Headers(init?.headers).get('authorization') ?? '');
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
  };
  const saved = { ...config, upstream: 'openai-compatible' };
  for (const base_url of [saved.base_url, 'https://other.test/v1']) {
    const result = await connection(
      { ...args, config: { ...config, api_key: null, base_url } },
      mock,
      saved,
    );
    assert.equal(result.ok, true);
  }
  assert.equal(headers.length, 2);
  assert.match(headers[0], /dummy-secret/);
  assert.doesNotMatch(headers[1], /dummy-secret/);
});

test('connection: organization is official-only and custom request bodies stay out of probes', async () => {
  for (const base_url of ['https://api.openai.com/v1', 'https://proxy.test/v1']) {
    let sent: RequestInit | undefined;
    const result = await connection(
      {
        mode: 'test',
        config: {
          ...config,
          upstream: 'openai-compatible',
          base_url,
          organization: 'org-test',
          extra_body: { top_k: 42 },
        },
      },
      async (_, init) => {
        sent = init;
        return Response.json({
          choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        });
      },
    );
    assert.equal(result.ok, true);
    assert.equal(
      new Headers(sent?.headers).get('OpenAI-Organization'),
      base_url === 'https://api.openai.com/v1' ? 'org-test' : null,
    );
    assert.doesNotMatch(String(sent?.body), /top_k|org-test/);
  }
});
