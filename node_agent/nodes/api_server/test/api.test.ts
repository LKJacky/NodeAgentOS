import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiServerNode, renderApiPage } from '../src/index.ts';
import { apiTokenFor, startApiServer, type ApiCall } from '../src/server.ts';

const BUS_TOKEN = 'bus-secret';
const TOKEN = apiTokenFor(BUS_TOKEN, 'tenant-a');

async function withServer(call: ApiCall, fn: (url: string) => Promise<void>): Promise<void> {
  const server = await startApiServer({
    busToken: BUS_TOKEN,
    call,
    host: '127.0.0.1',
    port: 0,
  });
  try {
    await fn(server.url);
  } finally {
    await server.stop();
  }
}

function post(url: string, body: unknown, token = TOKEN): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

test('health is open and every chat route needs the token', async () => {
  await withServer(
    async () => [],
    async (url) => {
      assert.equal((await fetch(`${url}/health`)).status, 200);
      assert.equal(
        (await post(`${url}/v1/chat/completions`, { message: 'hi' }, 'wrong')).status,
        401,
      );
      assert.equal((await post(`${url}/v1/chat`, { message: 'hi' }, 'wrong')).status, 401);
    },
  );
});

test('chat returns an OpenAI-style completion and passes the last message', async () => {
  const calls: { cap: string; args: Record<string, unknown>; tenant: string }[] = [];
  await withServer(
    async (_node, cap, args, tenant) => {
      calls.push({ cap, args, tenant });
      return [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
      ];
    },
    async (url) => {
      const response = await post(`${url}/v1/chat/completions`, {
        model: 'agent',
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'hello' },
        ],
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        object: string;
        choices: { message: { content: string } }[];
      };
      assert.equal(body.object, 'chat.completion');
      assert.equal(body.choices[0]?.message.content, 'hi there');
      assert.equal(calls[0]?.cap, 'chat');
      assert.deepEqual(calls[0]?.args.msg, { role: 'user', content: 'hello' });
      assert.equal(calls[0]?.tenant, 'tenant-a');
    },
  );
});

test('the token names the tenant used for the bus call', async () => {
  const calls: string[] = [];
  const server = await startApiServer({
    busToken: BUS_TOKEN,
    call: async (_node, _cap, _args, tenantId) => {
      calls.push(tenantId);
      return [];
    },
    host: '127.0.0.1',
    port: 0,
  });
  try {
    const send = (tenant: string) =>
      post(`${server.url}/v1/chat`, { message: 'hi' }, apiTokenFor(BUS_TOKEN, tenant));
    assert.equal((await send('tenant-b')).status, 200);
    assert.deepEqual(calls, ['tenant-b']);
    assert.equal(
      (await post(`${server.url}/v1/chat`, { message: 'hi' }, 'not-a-token')).status,
      401,
    );
  } finally {
    await server.stop();
  }
});

test('a tenant that turned the API off is refused', async () => {
  let enabled = true;
  const server = await startApiServer({
    busToken: BUS_TOKEN,
    call: async () => [],
    enabledFor: () => enabled,
    host: '127.0.0.1',
    port: 0,
  });
  try {
    assert.equal((await post(`${server.url}/v1/chat`, { message: 'hi' })).status, 200);
    enabled = false;
    assert.equal((await post(`${server.url}/v1/chat`, { message: 'hi' })).status, 403);
  } finally {
    await server.stop();
  }
});

test('chat_no_wait is selected by path or wait=false', async () => {
  const caps: string[] = [];
  await withServer(
    async (_node, cap) => {
      caps.push(cap);
      return 'queued';
    },
    async (url) => {
      const direct = await post(`${url}/v1/chat_no_wait`, { message: 'go' });
      assert.equal(direct.status, 202);
      assert.equal((await direct.json()).status, 'queued');

      const viaBody = await post(`${url}/v1/chat/completions`, {
        message: 'go',
        wait: false,
      });
      assert.equal(viaBody.status, 202);
      assert.deepEqual(caps, ['chat_no_wait', 'chat_no_wait']);
    },
  );
});

test('model names the sub-agent and stream=true is refused', async () => {
  let seenAgent = '';
  await withServer(
    async (_node, _cap, args) => {
      seenAgent = String(args.agent ?? '');
      return [{ role: 'assistant', content: 'ok' }];
    },
    async (url) => {
      assert.equal((await post(`${url}/v1/chat`, { model: 'helper', message: 'go' })).status, 200);
      assert.equal(seenAgent, 'helper');
      assert.equal((await post(`${url}/v1/chat`, { model: 'agent', message: 'go' })).status, 200);
      assert.equal(seenAgent, '');
      assert.equal((await post(`${url}/v1/chat`, { message: 'go', stream: true })).status, 400);
    },
  );
});

test('models lists every agent the node runs', async () => {
  await withServer(
    async (_node, cap) => {
      if (cap !== 'agents') return [];
      return { agents: [{ name: 'agent' }, { name: 'helper' }] };
    },
    async (url) => {
      const response = await fetch(`${url}/v1/models`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as { data: { id: string }[] };
      assert.deepEqual(
        body.data.map((row) => row.id),
        ['agent', 'helper'],
      );
    },
  );
});

test('a missing message and an upstream failure are JSON errors', async () => {
  await withServer(
    async () => {
      throw new Error('agent is down');
    },
    async (url) => {
      assert.equal((await post(`${url}/v1/chat`, {})).status, 400);
      const failed = await post(`${url}/v1/chat`, { message: 'go' });
      assert.equal(failed.status, 502);
      assert.match(JSON.stringify(await failed.json()), /agent is down/);
    },
  );
});

test('status derives the token for the calling tenant, not for the process', async () => {
  const previous = process.env.NODE_AGENT_TOKEN;
  process.env.NODE_AGENT_TOKEN = 'bus-secret';
  try {
    const tokenFor = async (tenantId: string): Promise<string> => {
      const held = new Map<string, unknown>();
      const ctx = {
        tenantId,
        nodeId: 'api-server',
        bind: (key: string, create: (scope: object) => unknown) => {
          const current = held.get(key);
          if (current !== undefined) return current;
          const made = create({
            tenantId,
            unit: () => ({
              meta: { enabled: true },
              load: async () => undefined,
              save: async () => undefined,
            }),
          });
          held.set(key, made);
          return made;
        },
        unbind: (key: string) => held.delete(key),
      };
      const node = new ApiServerNode(ctx as never);
      const status = (await node.handlers.status({})) as { apiToken: string };
      return status.apiToken;
    };
    assert.equal(await tokenFor('tenant-a'), apiTokenFor('bus-secret', 'tenant-a'));
    assert.equal(await tokenFor('tenant-b'), apiTokenFor('bus-secret', 'tenant-b'));
    assert.notEqual(await tokenFor('tenant-a'), await tokenFor('tenant-b'));
  } finally {
    if (previous === undefined) delete process.env.NODE_AGENT_TOKEN;
    else process.env.NODE_AGENT_TOKEN = previous;
  }
});

test('the UI page introduces the endpoints and carries the node id for its switch', () => {
  const html = renderApiPage('api-server', {});
  assert.match(html, /\/v1\/chat\/completions/);
  assert.match(html, /\/v1\/chat_no_wait/);
  assert.match(html, /set-enabled/);
  assert.match(html, /Using this API/);
  assert.doesNotMatch(html, /privateToken|connect\.heading|Connect another node/);
  assert.match(html, /"api-server"/);
  assert.doesNotMatch(html, /__NODE__/);
});
