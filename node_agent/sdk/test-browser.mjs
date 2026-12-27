import assert from 'node:assert/strict';
import test from 'node:test';
import { subscribe } from '@node-agent/sdk/browser';

test('panel subscription deduplicates topics, filters messages and closes once', (t) => {
  const feed = { close: t.mock.fn() };
  const connect = t.mock.fn(() => feed);
  globalThis.location = { pathname: '/panel/agent-7/' };
  globalThis.NodeAgentEvents = { connect };
  t.after(() => {
    delete globalThis.location;
    delete globalThis.NodeAgentEvents;
  });
  const receive = t.mock.fn();
  const onOpen = t.mock.fn();
  const onError = t.mock.fn();
  assert.throws(() => subscribe([], receive), /topic/);
  assert.throws(() => subscribe('', receive), /topic/);
  const off = subscribe(['agent', 'agent.helper', 'agent'], receive, { onOpen, onError });
  assert.deepEqual(connect.mock.calls[0].arguments, ['/events?node=agent-7&topic=agent&topic=agent.helper']);
  feed.onopen();
  feed.onerror();
  feed.onopen();
  assert.equal(onOpen.mock.callCount(), 2);
  assert.equal(onError.mock.callCount(), 1);
  assert.equal(connect.mock.callCount(), 1);
  const event = { node: 'agent-7', topic: 'agent.helper', from: 'agent-7', value: false };
  feed.onmessage({ data: 'bad json' });
  feed.onmessage({ data: JSON.stringify({ ...event, node: 'another' }) });
  feed.onmessage({ data: JSON.stringify({ ...event, topic: 'other' }) });
  feed.onmessage({ data: JSON.stringify(event) });
  assert.equal(receive.mock.callCount(), 1);
  assert.deepEqual(receive.mock.calls[0].arguments, [false, event]);
  off();
  off();
  assert.equal(feed.close.mock.callCount(), 1);
  assert.equal(feed.onmessage, null);
});

test('a missing shared client fails explicitly without opening an independent stream', () => {
  assert.throws(() => subscribe('notes', () => {}), /WebUI panel/);
});
