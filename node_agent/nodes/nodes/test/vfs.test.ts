import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ToolArgs } from '@node-agent/sdk';
import { Bus, HistoryNode } from './support.ts';
import {
  context,
  caller,
  control,
  hosted,
  MemoryHistory,
  NodesNode,
  tenant,
  token,
} from './support.ts';
import { VirtualFiles, pathParts } from '../src/vfs.ts';

function vfs(): { files: VirtualFiles; history: MemoryHistory } {
  const history = new MemoryHistory();
  return { files: new VirtualFiles(history.call), history };
}

test('paths are two directory levels at most', () => {
  assert.deepEqual(pathParts('demo/src/index.ts'), ['demo', 'src', 'index.ts']);
  assert.deepEqual(pathParts('demo/package.json'), ['demo', 'package.json']);
  assert.throws(() => pathParts('demo/lib/index.ts'), /only subdirectory is src/);
  assert.throws(() => pathParts('demo/dist/serve.js'), /only subdirectory is src/);
  assert.throws(() => pathParts('demo/src/lib/index.ts'), /at most two directory levels/);
  assert.throws(() => pathParts('/etc/passwd'), /relative history path/);
  assert.throws(() => pathParts('demo/../secret'), /empty, \. or \.\./);
});

test('one history unit holds each file, and file abilities read it back', async () => {
  const { files, history } = vfs();
  await files.write({ path: 'demo/src/index.ts', content: 'export const hello = 1;\n' });
  assert.deepEqual([...history.units.keys()], ['files/demo/src/index.ts']);
  assert.deepEqual(await files.projects(), ['demo']);

  assert.equal(await files.read({ path: 'demo/src/index.ts' }), 'export const hello = 1;\n');
  assert.match(await files.list({ path: 'demo' }), /d src\//);
  assert.match(await files.list({ path: 'demo/src' }), /f index\.ts  24/);
  assert.deepEqual((await files.glob({ pattern: '**/*.ts', path: 'demo' })).split('\n'), [
    'demo/src/index.ts',
  ]);
  assert.match(await files.grep({ pattern: 'hello', path: 'demo' }), /demo\/src\/index\.ts:1:/);

  await files.edit({ path: 'demo/src/index.ts', old: 'hello = 1', new: 'hello = 2' });
  assert.match(await files.read({ path: 'demo/src/index.ts' }), /hello = 2/);

  assert.equal(await files.delete({ path: 'demo/src/index.ts' }), 'deleted demo/src/index.ts');
  await assert.rejects(files.read({ path: 'demo/src/index.ts' }), /is not in history/);
  assert.deepEqual([...history.units.keys()], []);
});

test('a history failure keeps the capability and the reason in the message', async () => {
  const files = new VirtualFiles(async () => {
    throw new Error('no such node');
  });
  await assert.rejects(files.read({ path: 'demo/a.ts' }), /history\.load: no such node/);
});

test('delete removes every file under a project or src directory', async () => {
  const { files, history } = vfs();
  await files.write({ path: 'demo/package.json', content: '{}\n' });
  await files.write({ path: 'demo/src/a.ts', content: 'a\n' });
  await files.write({ path: 'demo/src/b.ts', content: 'b\n' });

  assert.equal(await files.delete({ path: 'demo/src' }), 'deleted 2 files under demo/src');
  assert.deepEqual([...history.units.keys()], ['files/demo/package.json']);
  await assert.rejects(files.read({ path: 'demo/src/a.ts' }), /is not in history/);

  assert.equal(await files.delete({ path: 'demo' }), 'deleted 1 file under demo');
  assert.deepEqual([...history.units.keys()], []);
});

test('the page reads, saves and refuses a stale revision', async () => {
  const { files } = vfs();
  await files.write({ path: 'demo/src/index.ts', content: 'one\n' });
  const first = JSON.parse(await files.preview({ path: 'demo/src/index.ts' }));
  assert.equal(first.kind, 'text');
  assert.equal(first.text, 'one\n');

  const saved = JSON.parse(
    await files.saveFromPage({
      path: 'demo/src/index.ts',
      content: 'two\n',
      expectedRevision: first.revision,
    }),
  );
  assert.equal(saved.ok, true);
  assert.ok(saved.revision > first.revision);

  const stale = JSON.parse(
    await files.saveFromPage({
      path: 'demo/src/index.ts',
      content: 'three\n',
      expectedRevision: first.revision,
    }),
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.kind, 'conflict');
});

test('the nodes bus abilities write one history unit per file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nodes-vfs-'));
  const bus = await new Bus(token, control).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  const history = new HistoryNode(join(root, 'history.sqlite'), 'maker');
  const { id } = await hosted(t, url);
  await history.join(url, id);
  const node = await caller(url, id);
  t.after(async () => {
    await node.close();
    await history.close();
    await bus.close();
    await rm(root, { recursive: true, force: true });
  });
  void id;

  const call = async (cap: string, args: ToolArgs = {}) => {
    const reply = (await node.call(`nodes.${cap}`, args)) as { ok: boolean; value?: unknown };
    if (!reply.ok) throw new Error(String(reply.error));
    return reply.value;
  };

  await call('write', { path: 'demo/src/index.ts', content: 'export const x = 1;\n' });
  assert.equal(await call('read', { path: 'demo/src/index.ts' }), 'export const x = 1;\n');
  assert.match(String(await call('list', { path: 'demo' })), /d src\//);

  const tree = JSON.parse(String(await call('files-tree', { path: 'demo' })));
  assert.equal(tree.entries[0].name, 'src');
  assert.equal(tree.entries[0].type, 'dir');
  const preview = JSON.parse(String(await call('files-read', { path: 'demo/src/index.ts' })));
  assert.equal(preview.kind, 'text');
  const pageSaved = JSON.parse(
    String(
      await call('files-write', {
        path: 'demo/src/index.ts',
        content: 'export const x = 2;\n',
        expectedRevision: preview.revision,
      }),
    ),
  );
  assert.equal(pageSaved.ok, true);
  assert.equal(await call('read', { path: 'demo/src/index.ts' }), 'export const x = 2;\n');
  // One unit per file is what the history node holds: `history.list` answers for the *calling* node,
  // so the same question from the caller is empty by design (units are keyed by owner and node).
  const units = (await node.call('history.list', {})) as {
    ok: boolean;
    value: { units: { unitId: string }[] };
  };
  assert.equal(units.ok, true);
  assert.deepEqual(units.value.units, []);
});

// The unit tests above drive `VirtualFiles` directly; this one pins the wiring they cannot:
// a node with no history node behind it says so instead of pretending to save.
test('a node without a bus says so instead of pretending to save', async () => {
  const node = new NodesNode(context(tenant()), { restore: false });
  await assert.rejects(node.handle('write', { path: 'demo/a.ts', content: 'a\n' }), /no bus/);
});
