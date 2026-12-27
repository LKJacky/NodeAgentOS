import assert from 'node:assert/strict';
import test from 'node:test';
import { subscribe, subscribeSystem, watchNodes } from '@node-agent/sdk/browser';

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

test('shell subscriptions select the two infrastructure feeds without a panel path', (t) => {
  const feeds = [];
  globalThis.NodeAgentEvents = {
    connect(url) {
      const feed = { url, close: t.mock.fn() };
      feeds.push(feed);
      return feed;
    },
  };
  t.after(() => { delete globalThis.NodeAgentEvents; });
  const refresh = t.mock.fn();
  const stopNodes = subscribeSystem('nodes', refresh, { onOpen: refresh });
  const stopLanguage = subscribeSystem('language', () => {});
  assert.deepEqual(feeds.map((feed) => feed.url), [
    '/events?node=bus&topic=nodes',
    '/events?node=system&topic=language',
  ]);
  feeds[0].onopen();
  feeds[0].onmessage({ data: JSON.stringify({ node: 'bus', topic: 'nodes', from: 'bus', value: [] }) });
  assert.equal(refresh.mock.callCount(), 2);
  stopNodes();
  assert.equal(feeds[0].close.mock.callCount(), 1);
  assert.equal(feeds[1].close.mock.callCount(), 0);
  stopLanguage();
});

test('standalone node watchers refresh on changes and after a connection interruption', (t) => {
  const feed = { close: t.mock.fn() };
  globalThis.window = { NodeAgentEventBroker: {} };
  globalThis.window.parent = globalThis.window;
  globalThis.NodeAgentEvents = { connect: () => feed };
  t.after(() => {
    delete globalThis.window;
    delete globalThis.NodeAgentEvents;
  });
  const refresh = t.mock.fn();
  const stop = watchNodes(refresh);
  feed.onopen();
  assert.equal(refresh.mock.callCount(), 0);
  feed.onmessage({ data: JSON.stringify({ node: 'bus', topic: 'nodes', from: 'bus', value: [] }) });
  feed.onerror();
  feed.onopen();
  assert.equal(refresh.mock.callCount(), 2);
  stop();
  assert.equal(feed.close.mock.callCount(), 1);
});
