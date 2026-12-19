import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MemoryHistory, NodesNode, context, nodes, tenant } from './support.ts';

/** The capabilities the manifest carries: what the bus will dispatch, in the order the page and the
 *  old package.json had them. */
const CAPABILITIES = [
  'read',
  'write',
  'edit',
  'delete',
  'list',
  'glob',
  'grep',
  'files-tree',
  'files-read',
  'files-write',
  'run-node',
  'list-nodes',
  'restore',
  'kill-node',
  'read-dev-doc',
  'ui',
];

test('nodes is a standalone node with history files and run-node only', (t) => {
  const node = nodes(t);
  assert.deepEqual(Object.keys(node.handlers), CAPABILITIES);
  for (const cap of CAPABILITIES) assert.equal(typeof node.handlers[cap], 'function');
  for (const gone of ['publish', 'exec', 'write-stdin', 'sessions', 'kill-session', 'write_stdin'])
    assert.equal(node.handlers[gone], undefined, `nodes no longer has ${gone}`);
});

test('the manifest in package.json describes exactly the handlers', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    node: { id: string; caps: Record<string, { type?: string }>; entry: string; icon: string };
  };
  assert.equal(pkg.node.id, 'nodes');
  assert.deepEqual(Object.keys(pkg.node.caps), CAPABILITIES);
  for (const [cap, schema] of Object.entries(pkg.node.caps))
    assert.equal(schema.type, 'object', `${cap} has a JSON Schema type`);
  // The old dotted / underscored capability names are gone: the SDK's cap name is a bus name, so a
  // dot or an underscore in it would break `<node>.<cap>`.
  for (const gone of ['files.tree', 'files.read', 'files.write', 'run_node', 'list_nodes'])
    assert.equal(pkg.node.caps[gone], undefined);
});

test('a node instance is one invocation: the page and the guide need no bus', async (t) => {
  const node = new NodesNode(context(tenant()));
  assert.equal(typeof node.handle, 'function');
  const page = await node.handle('ui');
  assert.equal((page as { format?: unknown }).format, 'divkit');
});

test('the page is a DivKit home whose centre is the I want / 我 想要 composer', async (t) => {
  const node = nodes(t);
  const page = await node.handle('ui');
  assert.equal((page as { format?: string }).format, 'divkit');
  const card = JSON.stringify(page);
  assert.match(card, /"hint_text":"I want"/, 'the English composer prompt is I want');
  assert.match(card, /"text_variable":"want"/, 'the composer is one DivKit input');
  assert.match(card, /"action":"create"/);
  assert.match(card, /@\{want\}/, 'the action carries what the reader typed');
  assert.equal(card.includes('__NODE__'), false, 'the page carries its own name');
  assert.equal(card.includes('<html'), false, 'the page is DivKit, not the old HTML document');

  const chinese = JSON.stringify(await node.handle('ui', { language: 'zh-CN' }));
  assert.match(chinese, /"hint_text":"我 想要"/, 'the Chinese composer prompt is 我 想要');
});

test('the composer sends the wanted node to the agent as a chat message', async (t) => {
  const calls: { node: string; cap: string; args: Record<string, unknown> }[] = [];
  const node = nodes(t, {
    call: async (target, cap, args) => {
      calls.push({ node: target, cap, args: args as Record<string, unknown> });
      return [];
    },
  });
  const sent = await node.handle('ui', { action: 'create', want: '天气提醒' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.node, 'agent');
  assert.equal(calls[0]?.cap, 'chat_no_wait');
  const message = calls[0]?.args as { msg: { role: string; content: string } };
  assert.equal(message.msg.role, 'user');
  const prompt = message.msg.content;
  // The prompt tells the agent what nodes is, the environment, and every capability interface.
  assert.match(prompt, /## What `nodes` is/);
  assert.match(prompt, /## Environment/);
  assert.match(prompt, /## Capabilities/);
  assert.match(prompt, /no host filesystem and no raw shell/);
  assert.match(prompt, /depend only on `@node-agent\/sdk`/);
  for (const cap of CAPABILITIES)
    assert.ok(prompt.includes(`nodes.${cap}(`), `the prompt lists nodes.${cap}`);
  assert.match(prompt, /nodes\.run-node\(\{path: Path/);
  assert.match(prompt, /the user wants a node like this: 天气提醒/);
  assert.doesNotMatch(prompt, /用户想要一个/, 'the English prompt has no Chinese template');
  const card = JSON.stringify(sent);
  assert.match(card, /Sent to the agent: it will build a node for/);
  assert.match(card, /天气提醒/);
  assert.match(card, /"text_variable":"want"/);

  const before = calls.length;
  const empty = await node.handle('ui', { action: 'create', want: '   ' });
  assert.equal(calls.length, before, 'an empty sentence does not reach the agent');
  assert.match(JSON.stringify(empty), /Tell the agent what kind of node you want first/);

  // The same action in Chinese: sections, capability argument labels and the request are localized.
  calls.length = 0;
  const chinese = await node.handle('ui', {
    action: 'create',
    want: '天气提醒',
    language: 'zh-CN',
  });
  assert.equal(calls.length, 1);
  const zhPrompt = (calls[0]?.args as { msg: { content: string } }).msg.content;
  assert.match(zhPrompt, /## `nodes` 是什么/);
  assert.match(zhPrompt, /## 环境/);
  assert.match(zhPrompt, /## 可调用的接口/);
  assert.match(zhPrompt, /nodes\.run-node\(\{path: 路径/);
  assert.match(zhPrompt, /用户想要一个 天气提醒 的 node/);
  for (const cap of CAPABILITIES)
    assert.ok(zhPrompt.includes(`nodes.${cap}(`), `the Chinese prompt lists nodes.${cap}`);
  assert.match(JSON.stringify(chinese), /已发送给 Agent/);
});

test('the DivKit tabs reach projects, files and the guide', async (t) => {
  const history = new MemoryHistory();
  const node = nodes(t, {
    call: async (target, cap, args) => {
      if (target === 'history') return await history.call(cap, args);
      throw new Error(`unexpected call ${target}.${cap}`);
    },
  });
  const projects = JSON.stringify(await node.handle('ui', { tab: 'nodes' }));
  assert.match(projects, /No node projects yet/);
  assert.match(projects, /"tab":"home"/, 'the empty state links home');

  const files = JSON.stringify(await node.handle('ui', { tab: 'files' }));
  assert.match(files, /"text":"Files"/);
  assert.match(files, /Pick a file to open it here/);

  const doc = JSON.stringify(await node.handle('ui', { tab: 'doc' }));
  assert.match(doc, /Using and writing a node/);
});

test('read-dev-doc answers the developer guide, and it is the file on disk', async (t) => {
  const node = nodes(t);
  const answer = await node.handle('read-dev-doc');
  assert.equal(typeof answer, 'string');
  const guide = String(answer);
  assert.match(guide, /^# Using and writing a node/);
  // The guide must be the shared file a developer edits, not a stale copy inside dist.
  const onDisk = readFileSync(new URL('../../../../docs/node_dev/en.md', import.meta.url), 'utf8');
  assert.equal(answer, onDisk);

  const chinese = await node.handle('read-dev-doc', { language: 'zh-CN' });
  assert.equal(typeof chinese, 'string');
  assert.match(String(chinese), /^# 使用和编写 node/);
  assert.equal(
    chinese,
    readFileSync(new URL('../../../../docs/node_dev/zh.md', import.meta.url), 'utf8'),
  );
  // And it has to keep the parts a reader looks for, the page's tabs first of all.
  for (const heading of [
    '## 1. Using this node',
    '## 2. The node contract',
    '## 7. Persistence: history in the cloud, the disk at the edge',
    '## 9. Testing it',
    '## 10. Checklist',
  ])
    assert.ok(guide.includes(heading), `the guide keeps ${heading}`);
  // The Doc tab is the interface reference too: every capability the manifest carries is named.
  for (const cap of CAPABILITIES)
    assert.ok(guide.includes(`nodes.${cap}`), `the guide documents nodes.${cap}`);
});
