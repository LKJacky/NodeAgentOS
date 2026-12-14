import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { NodesNode, context, nodes, tenant } from './support.ts';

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
  'publish',
  'kill-node',
  'read-dev-doc',
  'ui',
];

test('nodes is a standalone node with history files and run-node only', (t) => {
  const node = nodes(t);
  assert.deepEqual(Object.keys(node.handlers), CAPABILITIES);
  for (const cap of CAPABILITIES) assert.equal(typeof node.handlers[cap], 'function');
  for (const gone of ['exec', 'write-stdin', 'sessions', 'kill-session', 'write_stdin'])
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
  const node = new NodesNode(context(tenant()), { restore: false });
  assert.equal(typeof node.handle, 'function');
  const page = await node.handle('ui');
  assert.match(String(page), /__NODE__|nodes/);
  assert.equal(String(page).includes('__NODE__'), false, 'the page carries its own name');
});

test('the page has three tabs - Doc, Nodes, Files - and Doc is the one it opens on', () => {
  const page = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
  // The tab strip: the same three names, in the same order, as the panes below it.
  const tabs = [...page.matchAll(/<button[^>]*data-tab="([a-z]+)"[^>]*>([^<]+)<\/button>/g)].map(
    (match) => [match[1], match[2]],
  );
  assert.deepEqual(tabs, [
    ['doc', 'Doc'],
    ['nodes', 'Nodes'],
    ['files', 'Files'],
  ]);
  for (const id of ['doc-pane', 'nodes-pane', 'files-pane'])
    assert.match(page, new RegExp(`id="${id}"`), `the page has ${id}`);
  // One place decides which tab is open, and the address bar remembers it: #doc, #nodes, #files.
  assert.match(page, /const TABS = \['doc', 'nodes', 'files'\]/);
  assert.match(page, /const DEFAULT_TAB = 'doc'/);
  assert.match(page, /history\.replaceState\(null, '', `#\$\{chosen\}`\)/);
  // Doc is this node's guide, rendered by the page's own markdown.
  assert.match(page, /\$\{NODE\}\.read-dev-doc/);
});

test('read-dev-doc answers the developer guide, and it is the file on disk', async (t) => {
  const node = nodes(t);
  const answer = await node.handle('read-dev-doc');
  assert.equal(typeof answer, 'string');
  const guide = String(answer);
  assert.match(guide, /^# Using and writing a node/);
  // The guide must be the file a developer edits, not a stale copy inside dist.
  const onDisk = readFileSync(new URL('../dev_doc.md', import.meta.url), 'utf8');
  assert.equal(answer, onDisk);
  // And it has to keep the parts a reader looks for, the page's tabs first of all.
  for (const heading of [
    '## 1. Using this node',
    '## 2. The node contract',
    '## 7. Persistence: history in the cloud, the disk at the edge',
    '## 9. Testing it',
    '## 10. Publishing it',
  ])
    assert.ok(guide.includes(heading), `the guide keeps ${heading}`);
  // The Doc tab is the interface reference too: every capability the manifest carries is named.
  for (const cap of CAPABILITIES)
    assert.ok(guide.includes(`nodes.${cap}`), `the guide documents nodes.${cap}`);
});
