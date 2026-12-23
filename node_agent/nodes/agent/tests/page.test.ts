// The page and the manifest: the shell document the node hands out, the React bundle it names, the
// capabilities the app calls, and the `asset` capability that serves the bundle. Since the page is a
// React app, what is asserted here is the shell and the build; the app's own logic lives in
// `src/ui/model.ts` and is tested in `ui-model.test.ts`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { loadNodePackage, manifestFromPackage } from '@node-agent/sdk';
import { AgentNode, CAPABILITIES, page } from '../src/agent.ts';
import { ScriptedProvider } from './scripted_model.ts';
import { FakeNet, startAgent } from './harness.ts';

const ROOT = new URL('..', import.meta.url);
const SOURCE = readFileSync(new URL('src/ui.html', ROOT), 'utf8');
const APP = [
  readFileSync(new URL('src/ui/App.tsx', ROOT), 'utf8'),
  readFileSync(new URL('src/ui/Settings.tsx', ROOT), 'utf8'),
  readFileSync(new URL('src/ui/Transcript.tsx', ROOT), 'utf8'),
].join('\n');

/** A capability handler the way an `asset` call reaches it, without a bus: the page bundle is a file
 *  beside the compiled module, and the answer is what the webui serves. */
function assetCall(path: string): unknown {
  const instance = new AgentNode({
    nodeId: 'agent',
    tenantId: 't',
    from: 'probe',
    deadline: Date.now() + 1_000,
    signal: new AbortController().signal,
    call: async () => ({}),
    publish: () => undefined,
    fetch,
  } as never);
  return instance.handlers['asset']?.({ path });
}

test('the page is handed out with this node name filled in', () => {
  assert.match(
    SOURCE,
    /window\.__NODE_AGENT_NAME__ = "__NODE__";/,
    'the shell carries the placeholder',
  );
  const filled = page('agent-2');
  assert.doesNotMatch(filled, /__NODE__/);
  assert.match(filled, /window\.__NODE_AGENT_NAME__ = "agent-2";/);
  // The renderer is inlined: the page draws Markdown without reaching for another route.
  assert.doesNotMatch(filled, /__MARKDOWN_IT__/);
  assert.match(filled, /markdownit/);
  // And the app is a bundle beside the page, not a script tag's worth of inline code.
  assert.match(filled, /<script type="module" src="\.\/ui\.js"><\/script>/);
  assert.match(filled, /<link rel="stylesheet" href="\.\/ui\.css" \/>/);
  assert.match(filled, /<div id="root"><\/div>/);
});

test('the renderer inlined in the page can be used the way the page uses it', () => {
  // The app registers its markdown plugins with `.use(...)` before it renders anything. A renderer
  // without `use` throws on that line, so the fallback has to carry the same surface as the real
  // bundle, and the package has to find a bundle in copies that ship no `dist/markdown-it.min.js`.
  const source = readFileSync(new URL('src/agent.ts', ROOT), 'utf8');
  const fallback = /const PLAIN_TEXT_RENDERER = `([\s\S]*?)`;/.exec(source)?.[1];
  assert.ok(fallback, 'the fallback renderer is a literal');
  assert.match(fallback, /use\s*:/, 'the fallback carries use()');
  assert.match(fallback, /render\s*:/, 'and render()');
  assert.match(
    source,
    /markdown-it\/dist\/markdown-it\.js/,
    'a package without the minified bundle still gives the page the real renderer',
  );
});

test('every script the page carries parses', () => {
  const blocks = [...SOURCE.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(blocks.length > 0, 'the page has scripts');
  for (const [index, block] of blocks.entries()) {
    const code = block[1] ?? '';
    if (code.trim() === '') continue;
    assert.doesNotThrow(() => new vm.Script(code), `script block ${index} parses`);
  }
});

test('the manifest declares the capabilities this package serves', () => {
  const manifest = manifestFromPackage(
    JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')),
    { directory: fileURLToPath(ROOT) },
  );
  assert.equal(manifest.name, 'agent');
  assert.deepEqual(Object.keys(manifest.caps).sort(), [...CAPABILITIES].sort());
  assert.deepEqual(manifest.bindings, ['agent-runtime'], 'the runtime the host keeps per tenant');
  const panel = manifest.caps['ui'] as Record<string, unknown>;
  assert.equal(panel.slot, 'left', 'the webui puts the agent in the left column');
  assert.match(String(panel.icon), /^<svg/);
  assert.match(String(manifest.caps['chat']?.description), /hand this agent one message/);
  const asset = manifest.caps['asset'] as Record<string, unknown>;
  assert.equal(asset.expose, false, 'the bundle is for the shell, not for siblings or the model');
});

test('the stream capability is the page\u2019s own: hidden from other nodes, still served to the page', () => {
  const manifest = manifestFromPackage(
    JSON.parse(readFileSync(new URL('package.json', ROOT), 'utf8')),
    { directory: fileURLToPath(ROOT) },
  );
  const stream = manifest.caps['stream'] as Record<string, unknown>;
  assert.ok(stream, 'the page has a way to fill a gap in the deltas');
  assert.equal(stream.expose, false, 'a page\u2019s own read, not a door in the directory');
  assert.match(
    String(stream.description),
    /gap|delta/i,
    'it is for resyncing a stream, not a transcript read',
  );
  assert.ok(
    APP.includes("'stream'"),
    'the app is the caller: one read, only when a delta went missing',
  );
});

test('the page calls only capabilities this node has', () => {
  // A capability name is the quoted first argument of a call: `call('stream', …)`, after any generic.
  const called = new Set(
    [...APP.matchAll(/call(?:<[^()]*?>)?\s*\(\s*'([a-z_]+)'/g)].map((m) => String(m[1])),
  );
  assert.ok(called.size > 0, 'the app calls its own node');
  for (const cap of called) {
    assert.ok((CAPABILITIES as readonly string[]).includes(cap), `the app calls ${cap}`);
  }
  for (const wanted of [
    'chat_no_wait',
    'history',
    'status',
    'stream',
    'stop',
    'provider',
    'answer',
  ]) {
    assert.ok(called.has(wanted), `the page uses ${wanted}`);
  }
});

test('the ui capability answers with the page', async () => {
  const agent = await startAgent({ net: new FakeNet(), provider: new ScriptedProvider() });
  try {
    const html = String(await agent.call('ui', {}));
    assert.match(html, /window\.__NODE_AGENT_NAME__ = "agent";/);
    assert.doesNotMatch(html, /__NODE__/);
  } finally {
    await agent.stop();
  }
});

test('the asset capability serves the build and nothing else', () => {
  const script = assetCall('ui.js') as { content: string; type: string } | null;
  assert.ok(script, 'ui.js is served');
  assert.match(script.type, /javascript/);
  assert.ok(script.content.length > 1000, 'the bundle is the app, not a stub');
  const style = assetCall('ui.css') as { content: string; type: string } | null;
  assert.ok(style, 'ui.css is served');
  assert.match(style.type, /css/);
  assert.equal(assetCall('../package.json'), null, 'a path outside the build is not readable');
  assert.equal(assetCall('index.js'), null, 'and neither is a file the build did not write');
});

test('a page read and a stop do not start a runtime', async () => {
  const agent = await startAgent({
    net: new FakeNet().withHistory(),
    provider: new ScriptedProvider(),
    materialize: false,
  });
  try {
    await agent.call('ui', {});
    assert.equal(agent.runtime.env, null, 'ui reads the page without starting the runtime');
    await agent.call('status', {});
    assert.equal(agent.runtime.env, null, 'status reads storage without starting the runtime');
    assert.deepEqual(await agent.call('stream', {}), { stream: null });
    assert.equal(await agent.call('stop', {}), 'nothing to stop');
    await assert.rejects(
      () => agent.call('answer', { id: 'no_call', answer: 'yes' }),
      /no turn is waiting for an answer/,
    );
    assert.equal(agent.runtime.env, null, 'none of the reads or the stop woke the runtime');
  } finally {
    await agent.stop();
  }
});

test('the app draws the question, the stop button and the provider switch', () => {
  for (const wanted of [
    'AskCard',
    'className="stop"',
    'id="provider-switch"',
    'className="notice"',
    'reasoning_content',
    'compactTokens',
  ]) {
    assert.ok(APP.includes(wanted), `the app carries ${wanted}`);
  }
});

test('the package loads as a node definition the shared runtime can host', async () => {
  const loaded = await loadNodePackage(fileURLToPath(ROOT));
  assert.equal(loaded.manifest.name, 'agent');
  assert.equal(loaded.Node.name, 'AgentNode');
  const instance = new loaded.Node({
    nodeId: 'agent',
    tenantId: 't',
    from: 'probe',
    deadline: Date.now() + 1_000,
    signal: new AbortController().signal,
    call: async () => ({}),
    publish: () => undefined,
    fetch,
  });
  assert.deepEqual(Object.keys(instance.handlers).sort(), [...CAPABILITIES].sort());
  await instance.dispose();
});
