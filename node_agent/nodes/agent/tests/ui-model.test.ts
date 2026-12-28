// The page's pure half: how an answer is assembled out of deltas, how a gap in them is noticed, and
// the two small shapes the rail and the footer are drawn from. The React components around these are
// a paint; everything that decides *what* to draw is here, where a test can read it without a DOM.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accept,
  applyDelta,
  askOutcome,
  compactTokens,
  draft,
  railOrder,
  SETTINGS_GESTURE_MS,
  SETTINGS_TAPS,
  startOf,
  tap,
  type AgentRow,
  type Taps,
} from '../src/ui/model.ts';

test('a stream starts where its start frame says it does', () => {
  assert.deepEqual(startOf({ id: 's1', messageId: 'm1', seq: 3 }), {
    id: 's1',
    messageId: 'm1',
    seq: 3,
  });
  assert.deepEqual(
    startOf(null),
    { id: '', messageId: null, seq: 0 },
    'a frame with no fields is a fresh stream',
  );
  assert.deepEqual(
    startOf({ id: 7, seq: '2' }),
    { id: '', messageId: null, seq: 0 },
    'only the declared types count',
  );
});

test('deltas are added to a draft, never to what was drawn', () => {
  const empty = draft();
  assert.deepEqual(empty, { role: 'assistant', content: '' });
  const first = applyDelta(empty, { content: 'Hel' });
  const second = applyDelta(first, { content: 'lo' });
  assert.equal(empty.content, '', 'the draft it started from is untouched');
  assert.equal(first.content, 'Hel');
  assert.equal(second.content, 'Hello');
  assert.deepEqual(applyDelta(null, { content: 'x' }), { role: 'assistant', content: 'x' });
});

test('a reasoning delta and a content delta accumulate apart', () => {
  const one = applyDelta(null, { reasoning_content: 'think ' });
  const two = applyDelta(one, { content: 'answer' });
  const three = applyDelta(two, { reasoning_content: 'more' });
  assert.equal(three.reasoning_content, 'think more');
  assert.equal(three.content, 'answer');
});

test('a tool call is assembled by its index', () => {
  const one = applyDelta(null, {
    tool_calls: [{ index: 0, id: 'c1', name: 'read', arguments: '{"pa' }],
  });
  const two = applyDelta(one, { tool_calls: [{ index: 0, arguments: 'th":"a"}' }] });
  const three = applyDelta(two, { tool_calls: [{ index: 1, id: 'c2', name: 'todo' }] });
  assert.equal(three.tool_calls?.length, 2);
  assert.equal(three.tool_calls?.[0]?.function.name, 'read');
  assert.equal(three.tool_calls?.[0]?.function.arguments, '{"path":"a"}');
  assert.equal(three.tool_calls?.[1]?.id, 'c2');
  assert.equal(
    one.tool_calls?.[0]?.function.arguments,
    '{"pa',
    'the earlier message still holds its half',
  );
});

test('only the next delta applies; anything else is a gap', () => {
  const state = { id: 's1', messageId: 'm1', seq: 1 };
  assert.deepEqual(accept(state, { id: 's1', seq: 2 }), {
    state: { id: 's1', messageId: 'm1', seq: 2 },
    apply: true,
    gap: false,
  });
  const skipped = accept(state, { id: 's1', seq: 4 });
  assert.equal(skipped.apply, false);
  assert.equal(skipped.gap, true, 'a lost frame is a gap, not a patch to glue on');
  assert.equal(skipped.state, state, 'the reader keeps where it was');
  assert.equal(
    accept(state, { id: 'other', seq: 2 }).gap,
    true,
    'another stream is another stream',
  );
  assert.equal(
    accept(null, { id: 's1', seq: 1 }).gap,
    true,
    'a delta with no start to follow is a gap too',
  );
  assert.equal(
    accept(state, { id: 's1', seq: 2.5 }).gap,
    true,
    'a seq that is not an integer is not a seq',
  );
});

test('token counts are compact', () => {
  assert.equal(compactTokens(0), '0');
  assert.equal(compactTokens(999), '999');
  assert.equal(compactTokens(1_000), '1k');
  assert.equal(compactTokens(1_240), '1.2k');
  assert.equal(compactTokens(12_400), '12k');
  assert.equal(compactTokens(1_500_000), '1.5m');
  assert.equal(compactTokens(999_999), '1m', 'rounding up to the next unit reads as that unit');
  assert.equal(compactTokens(999_500_000), '1b');
  assert.equal(compactTokens(Number.NaN), '—');
});

test('a question result reads as answered, cancelled, timed out or failed', () => {
  assert.deepEqual(askOutcome(null), { state: 'waiting' });
  assert.deepEqual(askOutcome('user chose: "yes"'), {
    state: 'answered',
    answer: 'user chose: "yes"',
  });
  assert.deepEqual(askOutcome('cancelled by user'), {
    state: 'cancelled',
    answer: 'cancelled by user',
  });
  assert.deepEqual(
    askOutcome(JSON.stringify({ answered: false, reason: 'timeout', answer: 'x' })),
    { state: 'timedOut', used: 'x' },
  );
  assert.deepEqual(askOutcome('Error: nope'), { state: 'failed', answer: 'Error: nope' });
});

test('the rail puts the main agent first and the sub-agents after it', () => {
  const row = (name: string, parent: string | null): AgentRow => ({
    name,
    topic: parent === null ? name : `${parent}.${name}`,
    parent,
    state: 'idle',
    children: 0,
  });
  const rows = [row('main.alpha', 'main'), row('main', null), row('main.beta', 'main')];
  assert.deepEqual(
    railOrder(rows).map((it) => it.name),
    ['main', 'main.alpha', 'main.beta'],
  );
});

test('a quick burst of taps opens the settings on its last one, and a longer gesture starts over', () => {
  let counted: Taps = { count: 0, since: 0 };
  const opened: boolean[] = [];
  for (let i = 0; i < SETTINGS_TAPS; i += 1) {
    const step = tap(counted, 1_000 + i * 200);
    counted = step.taps;
    opened.push(step.open);
  }
  assert.deepEqual(
    opened,
    [...Array(SETTINGS_TAPS - 1).fill(false), true],
    'only the last tap of the gesture opens the panel',
  );
  assert.deepEqual(counted, { count: 0, since: 0 }, 'and the gesture leaves nothing behind');

  let waiting: Taps = { count: 0, since: 0 };
  for (let i = 0; i < SETTINGS_TAPS - 1; i += 1) waiting = tap(waiting, 1_000 + i * 200).taps;
  assert.equal(waiting.count, SETTINGS_TAPS - 1, 'a tap short, the count is still waiting');
  const late = tap(waiting, 1_000 + SETTINGS_GESTURE_MS + 1);
  assert.deepEqual(
    late,
    { taps: { count: 1, since: 1_000 + SETTINGS_GESTURE_MS + 1 }, open: false },
    'a tap past the window is not part of the gesture: it starts a count of its own at one',
  );

  assert.equal(
    tap({ count: 1, since: 1_000 }, 1_000 + SETTINGS_GESTURE_MS).taps.count,
    2,
    'a tap exactly at the window still counts',
  );

  // Taps far enough apart that the gesture outlives its own window: every count is dropped rather
  // than left standing, so the last tap opens a gesture of its own instead of a panel.
  const gap = Math.floor(SETTINGS_GESTURE_MS / (SETTINGS_TAPS - 1)) + 1;
  let slow: Taps = { count: 0, since: 0 };
  const slowOpened: boolean[] = [];
  for (let i = 0; i < SETTINGS_TAPS; i += 1) {
    const step = tap(slow, 1_000 + i * gap);
    slow = step.taps;
    slowOpened.push(step.open);
  }
  assert.deepEqual(slowOpened, Array(SETTINGS_TAPS).fill(false), 'no panel on a long gesture');
  assert.equal(slow.count, 1, 'the tap after the window opens a gesture of its own');
  assert.equal(slow.since, 1_000 + (SETTINGS_TAPS - 1) * gap, 'and its window starts at that tap');
  assert.ok(
    (SETTINGS_TAPS - 2) * gap <= SETTINGS_GESTURE_MS,
    'all but the last tap fit the window, which is what makes the last the one that fails',
  );
});
