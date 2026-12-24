// The transcript as the reader sees it (a bounded window), and as history keeps it (one unit per
// line, one count that moves atomically).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HISTORY_MAX, historyCount, historyFrom, type HistoryWindow } from '../src/history.ts';
import { CachedModel, WindowMessages } from '../src/model.ts';
import { ScriptedProvider } from './scripted_model.ts';
import type { ChatReply, Message, Provider, StreamEvent } from '../src/types.ts';
import { FakeNet, startAgent } from './harness.ts';

/** A provider that reports a prompt count on every answer and counts what it was asked. */
class CountedProvider implements Provider {
  chats = 0;

  async chat(): Promise<ChatReply> {
    this.chats += 1;
    return {
      content: 'measured',
      usage: { prompt_tokens: 40, completion_tokens: 0, total_tokens: 40 },
    };
  }

  async *stream(): AsyncGenerator<StreamEvent> {
    yield { type: 'content', text: 'ok' };
    yield { type: 'usage', usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 } };
    yield { type: 'end', previous_response_id: null };
  }
}

test('a WindowMessages round-trips its content and refuses a broken window', () => {
  const window = new WindowMessages(
    [
      { role: 'user', content: 'forgotten' },
      { role: 'assistant', content: 'kept' },
    ],
    3,
  );
  const stored = JSON.parse(JSON.stringify(window));
  const back = WindowMessages.fromStored(stored);
  assert.ok(back !== null);
  assert.equal(back.total, 5);
  assert.equal(back.forgotten, 3);
  assert.deepEqual(back.slice(0, back.length), window.slice(0, window.length));
  assert.equal(
    WindowMessages.fromStored({ total: 5, forgotten: 3, messages: [] }),
    null,
    'a window whose length does not match its total is not a window',
  );
});

test('a window defaults to the newest lines and is clamped to the transcript', () => {
  assert.equal(historyCount(undefined), HISTORY_MAX);
  assert.equal(historyCount(0), 0);
  assert.equal(historyCount(5), 5);
  assert.equal(historyCount(9999), HISTORY_MAX);
  assert.equal(historyCount(-3), 0);
  assert.equal(historyFrom(undefined, 10), 0);
  assert.equal(historyFrom(4, 10), 4);
  assert.equal(historyFrom(40, 10), 10);
  assert.equal(historyFrom(-2, 10), 0);
});

test('history answers with where the window sits in the transcript', async () => {
  const agent = await startAgent({ provider: new ScriptedProvider() });
  try {
    await agent.call('chat', { msg: { content: 'hello' } });
    const all = (await agent.call('history', {})) as HistoryWindow;
    assert.equal(all.total, all.messages.length);
    assert.equal(all.from, 0);
    const tail = (await agent.call('history', { from: 2, count: 3 })) as HistoryWindow;
    assert.equal(tail.from, 2);
    assert.deepEqual(
      tail.messages.map((line: Message) => line.content),
      all.messages.slice(2, 5).map((line: Message) => line.content),
    );
    const past = (await agent.call('history', { from: 999 })) as HistoryWindow;
    assert.equal(past.from, all.total, 'an index past the end reads as the end');
    assert.deepEqual(past.messages, []);
  } finally {
    await agent.stop();
  }
});

test('history ignores forgotten and reads the requested index directly', async () => {
  const net = new FakeNet().withHistory();
  const tenant = 'history-forgotten';
  const agent = await startAgent({ net, provider: new ScriptedProvider(), tenantId: tenant });
  try {
    await agent.call('chat', { msg: { content: 'hello' } });
    const state = net.unit('conversation', tenant) as { messages: number };
    const total = state.messages;
    net.putUnit('conversation', { ...state, forgotten: 2 }, tenant);
    const window = (await agent.call('history', { from: 0, count: total })) as HistoryWindow;
    assert.equal(window.from, 0, 'forgotten does not move the history window');
    assert.equal(
      window.messages.length,
      total,
      'every stored line from the requested index is read',
    );
  } finally {
    await agent.stop();
  }
});

test('a transcript is written one unit per line and read back after a restart', async () => {
  const net = new FakeNet().withHistory();
  const first = await startAgent({ net, provider: new ScriptedProvider(), tenantId: 't1' });
  let lines = 0;
  try {
    await first.call('chat', { msg: { content: 'hello' } });
    const window = (await first.call('history', {})) as HistoryWindow;
    lines = window.total;
    assert.ok(lines >= 2, `the turn wrote ${lines} lines`);
    const state = net.unit('conversation', 't1') as { messages: number };
    assert.equal(state.messages, lines);
    assert.ok(net.unit('conversation.0', 't1') !== undefined);
  } finally {
    await first.stop();
  }

  const second = await startAgent({ net, provider: new ScriptedProvider(), tenantId: 't1' });
  try {
    const window = (await second.call('history', {})) as HistoryWindow;
    assert.equal(window.total, lines, 'the restart continued the same transcript');
    assert.equal(window.messages[0]?.role, 'user');
  } finally {
    await second.stop();
  }
});

test('a committed line is announced only after the history state holds it', async () => {
  const net = new FakeNet().withHistory();
  const tenant = 'announce-order';
  let stateAtFirstAnnouncement: number | null = null;
  const agent = await startAgent({
    net,
    provider: new ScriptedProvider(),
    tenantId: tenant,
    runtime: {
      onCommit: () => {
        if (stateAtFirstAnnouncement !== null) return;
        const state = net.unit('conversation', tenant) as { messages?: number } | undefined;
        stateAtFirstAnnouncement = state?.messages ?? 0;
      },
    },
  });
  try {
    await agent.call('chat', { msg: { content: 'hello' } });
    assert.ok(
      (stateAtFirstAnnouncement ?? 0) >= 1,
      'the page heard about the line only after conversation.messages counted it',
    );
  } finally {
    await agent.stop();
  }
});

test('the active window is persisted on close and trusted by total and forgotten', async () => {
  const net = new FakeNet().withHistory();
  const tenant = 'window-cache';
  const first = await startAgent({ net, provider: new ScriptedProvider(), tenantId: tenant });
  try {
    await first.call('chat', { msg: { content: 'hello' } });
  } finally {
    await first.stop();
  }

  const cacheRevision = () => net.units.get(`${tenant}/conversation.cache`)?.revision ?? 0;
  const firstCacheRevision = cacheRevision();

  const cache = net.unit('conversation.cache', tenant) as {
    total: number;
    forgotten: number;
    messages: Message[];
  };
  assert.ok(cache !== undefined, 'closing the model wrote the window unit');
  assert.ok(cache.messages.length > 0);
  cache.messages[0] = { ...cache.messages[0], content: 'read from the cache' };
  net.putUnit('conversation.cache', cache, tenant);

  const second = await startAgent({ net, provider: new ScriptedProvider(), tenantId: tenant });
  try {
    assert.equal(
      second.runtime.model?.messages.at(0)?.content,
      'read from the cache',
      'a window whose total and forgotten match is read as one unit',
    );
  } finally {
    await second.stop();
  }
  assert.ok(
    cacheRevision() > firstCacheRevision,
    'a restart rewrites the cache instead of conflicting with the copy it loaded',
  );

  const stale = net.unit('conversation.cache', tenant) as {
    total: number;
    forgotten: number;
    messages: Message[];
  };
  stale.messages[stale.messages.length - 1] = {
    ...stale.messages[stale.messages.length - 1],
    content: 'not what the units hold',
  };
  net.putUnit('conversation.cache', stale, tenant);

  const third = await startAgent({ net, provider: new ScriptedProvider(), tenantId: tenant });
  try {
    const messages = third.runtime.model?.messages;
    assert.equal(
      messages?.at((messages?.length ?? 0) - 1)?.content,
      'not what the units hold',
      'a matching total and forgotten is trusted without reading the tail',
    );
  } finally {
    await third.stop();
  }
});

test('a turn that ends with an unanswered tool call is closed on the next start', async () => {
  const net = new FakeNet().withHistory();
  const call = {
    id: 'call_1',
    type: 'function',
    function: { name: 'list_nodes', arguments: '{}' },
  };
  net.putUnit('conversation', { messages: 2, usage: {} }, 't1');
  net.putUnit(
    'conversation.0',
    { role: 'user', content: 'hi', at: '2026-01-01T00:00:00.000Z' },
    't1',
  );
  net.putUnit(
    'conversation.1',
    { role: 'assistant', content: '', tool_calls: [call], at: '2026-01-01T00:00:01.000Z' },
    't1',
  );
  const agent = await startAgent({ net, provider: new ScriptedProvider(), tenantId: 't1' });
  try {
    // Reading the transcript builds the model, which is where the repair happens.
    await agent.call('chat_no_wait', { msg: { content: 'again' } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const window = (await agent.call('history', {})) as HistoryWindow;
    const repaired = window.messages.find((line) => line.tool_call_id === 'call_1');
    assert.equal(repaired?.content, 'unexpected exit');
  } finally {
    await agent.stop();
  }
});

test('a saved prompt count is reused after a restart, with no measuring call', async () => {
  const net = new FakeNet().withHistory();
  const tenant = 'prompt-count';
  const provider = new CountedProvider();
  const first = await startAgent({ net, provider, tenantId: tenant });
  try {
    await first.call('chat', { msg: { content: 'hello' } });
  } finally {
    await first.stop();
  }
  const state = net.unit('conversation', tenant) as { cachedNumTokens?: number };
  assert.equal(state.cachedNumTokens, 45, 'the count the provider reported is saved');
  assert.equal(provider.chats, 0, 'a fresh transcript has nothing to measure');

  const second = await startAgent({ net, provider, tenantId: tenant });
  try {
    assert.equal(
      second.runtime.model?.cachedNumTokens,
      45,
      'the saved count is read back with the transcript',
    );
    await second.call('chat', { msg: { content: 'again' } });
  } finally {
    await second.stop();
  }
  assert.equal(provider.chats, 0, 'the saved count is reused, not measured again');
});

test('a provider switch drops the prompt count, so the next round measures again', async () => {
  const first = new CountedProvider();
  const next = new CountedProvider();
  const model = new CachedModel(first);
  await model.pushMessages([{ role: 'user', content: 'hello' }]);
  model.usage.model_calls = 1;
  model.cachedNumTokens = 45;
  model.setProvider(next);
  assert.equal(model.cachedNumTokens, 0, 'a size belongs to the provider that measured it');

  await model.chatStream([], {});
  assert.equal(next.chats, 1, 'the new provider measures the transcript once');
  assert.equal(first.chats, 0, 'the old provider is not asked');
});
