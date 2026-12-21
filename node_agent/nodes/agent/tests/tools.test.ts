import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentBusEnv, type EnvHost } from '../src/env.ts';
import { TOOLS } from '../src/tools.ts';
import type { ToolCall } from '../src/types.ts';

function env(options: { allowSearchCache?: boolean; allow_node?: boolean } = {}): AgentBusEnv {
  const host = {
    busName: 'agent',
    selfName: 'agent',
    bus: {} as EnvHost['bus'],
    cache: {} as EnvHost['cache'],
    ask: async () => '',
  } as EnvHost;
  return new AgentBusEnv(host, options);
}

const call: ToolCall = {
  id: 'call_tools',
  type: 'function',
  function: { name: 'read_all_tools', arguments: '{}' },
};

test('read_all_tools is one of the tools the model is offered', () => {
  assert.ok(TOOLS.some((tool) => tool.function.name === 'read_all_tools'));
});

test('read_all_tools names every offered tool first, then gives the full definitions', async () => {
  const agent = env();
  const answer = await agent.execute(call);
  const [index, details] = answer.split('\nFULL TOOL DEFINITIONS\n');
  assert.ok(index !== undefined && details !== undefined, 'the index comes before the details');
  const names = [...index.matchAll(/^\d+\. ([a-z_]+)\(/gm)].map((match) => match[1]);
  assert.deepEqual(
    names,
    agent.tools.map((tool) => tool.function.name),
    'the prefix names every tool in the order it is offered',
  );
  assert.match(index, /^TOOLS \(\d+\)/);
  assert.match(
    index,
    /run_on_node\(node: string, tool_name: string, tool_args: object\)/,
    'every argument is listed with its type',
  );
  assert.match(
    index,
    /ask_user\(title: string, content\?: string, selections\?: array<string>, input\?: string, timeout_seconds\?: number, default\?: string\)/,
    'optional arguments carry a question mark',
  );
  for (const line of index.split('\n').slice(1)) {
    const description = line.split(' — ')[1] ?? '';
    assert.ok([...description].length <= 51, `summary stays short: ${line}`);
  }
  assert.ok(index.length < 4096, 'the whole index fits well inside the default input limit');
  assert.match(details, /"name": "whoami"/, 'the full definitions follow the index');
});

test('allowSearchCache off hides search_cache and refuses it if called', async () => {
  const envWithNoSearch = env({ allowSearchCache: false });
  const toolsText = envWithNoSearch.readAllTools();
  assert.doesNotMatch(toolsText, /search_cache/);
  const answer = await envWithNoSearch.execute({
    id: 'call_search',
    type: 'function',
    function: { name: 'search_cache', arguments: '{"entry":1,"pattern":"x"}' },
  });
  assert.match(answer, /switched off/);
});

test('allow_node off hides NODE_TOOLS and refuses calls to them', async () => {
  const envWithNoNodeTools = env({ allow_node: false });
  const names = envWithNoNodeTools.tools.map((tool) => tool.function.name);
  for (const name of ['list_nodes', 'list_node_tools', 'run_on_node'])
    assert.equal(names.includes(name), false, `${name} is not offered`);
  const answer = await envWithNoNodeTools.execute({
    id: 'call_run',
    type: 'function',
    function: {
      name: 'run_on_node',
      arguments: '{"node":"agent","tool_name":"whoami","tool_args":{}}',
    },
  });
  assert.match(answer, /switched off/);
});

test('models may only list shared and local providers, even on legacy nodes', async () => {
  const agent = env();
  const calls: string[] = [];
  const nodes = ['provider', 'local-provider'];
  Object.assign(agent.host.bus, {
    listNodes: async () => nodes.map((name) => ({ name })),
    listCapabilities: async () =>
      ['providers', 'row', 'chat', 'start_stream', 'future'].map((cap) => ({
        cap,
        parameters: {},
      })),
    call: async (node: string, cap: string) => {
      calls.push(`${node}.${cap}`);
      return 'ok';
    },
  });
  assert.deepEqual(
    (await agent.usable()).map((e) => e.tool),
    ['providers', 'providers'],
  );
  for (const node of nodes) {
    assert.match(await agent.runOnNode({ node, tool_name: 'row' }), /not in the usable list/);
    for (const action of ['save', 'delete'])
      assert.match(
        await agent.runOnNode({ node, tool_name: 'providers', tool_args: { action } }),
        /read-only/,
      );
    await agent.runOnNode({ node, tool_name: 'providers', tool_args: { action: 'list' } });
  }
  assert.deepEqual(calls, ['provider.providers', 'local-provider.providers']);
});

test('run_on_node refuses arguments the capability does not take, and coerces the numbers it does', async () => {
  const agent = env();
  const calls: Record<string, unknown>[] = [];
  Object.assign(agent.host.bus, {
    listNodes: async () => [{ name: 'notes' }],
    listCapabilities: async () => [
      {
        cap: 'read',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'number' },
            offset: { type: 'integer' },
            limit: { type: 'integer' },
          },
          required: ['id'],
        },
      },
      {
        cap: 'tags',
        parameters: { type: 'object', properties: {} },
      },
    ],
    call: async (_node: string, _cap: string, args: Record<string, unknown>) => {
      calls.push(args);
      return 'ok';
    },
  });

  const stray = await agent.runOnNode({
    node: 'notes',
    tool_name: 'read',
    tool_args: { id: 1, pages: 4 },
  });
  assert.match(stray, /notes\.read: unknown argument pages/);
  assert.match(stray, /notes\.read takes id, offset, limit/);
  assert.equal(calls.length, 0, 'nothing crossed the bus');

  const wrongType = await agent.runOnNode({
    node: 'notes',
    tool_name: 'read',
    tool_args: { id: 1, limit: 'many' },
  });
  assert.match(wrongType, /notes\.read: limit must be an integer, not "many"/);

  const noArgs = await agent.runOnNode({
    node: 'notes',
    tool_name: 'tags',
    tool_args: { tag: 'x' },
  });
  assert.match(noArgs, /notes\.tags: unknown argument tag/);
  assert.match(noArgs, /notes\.tags takes no arguments/);

  // A name every object inherits is not an argument the schema names: `toString` is refused
  // like any other name the capability does not take, one level down and at the top.
  const inherited = await agent.runOnNode({
    node: 'notes',
    tool_name: 'read',
    tool_args: { id: 1, toString: 'x' },
  });
  assert.match(inherited, /notes\.read: unknown argument toString/);
  assert.equal(
    agent.argumentProblem('read_all_tools', { toString: 'x' }),
    'read_all_tools: unknown argument toString -- read_all_tools takes no arguments',
  );

  // The number written as a string is the number it spells, one level down too.
  const coerced = await agent.runOnNode({
    node: 'notes',
    tool_name: 'read',
    tool_args: { id: 1, limit: '2' },
  });
  assert.equal(coerced, 'ok');
  assert.deepEqual(calls, [{ id: 1, limit: 2 }]);
});
