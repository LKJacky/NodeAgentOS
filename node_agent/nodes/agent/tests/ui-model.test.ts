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
  foldLevelFor,
  outline,
  railOrder,
  responseCut,
  startOf,
  type AgentRow,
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

test('an answer with headings is read as sections, fences and all', () => {
  const source = '## One\n\ntext\n### Under\n\nmore\n```\n## not a heading\n```\n## Two\n';
  const tree = outline(source);
  assert.equal(tree.parts.length, 2, 'two top-level sections, no stray prose');
  const first = tree.parts[0];
  assert.ok(first !== undefined && 'section' in first);
  assert.equal(first.section.level, 2);
  assert.equal(first.section.heading, 'One');
  const inner = first.section.parts;
  assert.ok(
    inner[1] !== undefined && 'section' in inner[1],
    'the deeper heading is a section of it',
  );
  assert.equal(inner[1].section.level, 3);
  const fenced = inner[1].section.parts[0];
  assert.ok(fenced !== undefined && 'text' in fenced, 'a heading inside a fence stays text');
  assert.ok(fenced.text.join('\n').includes('## not a heading'));
});

test('a long answer folds at the deepest heading that brings it inside the budget', () => {
  const body = Array.from({ length: 30 }, (_, line) => `line ${line + 1}`).join('\n');
  const short = outline('## One\n\nshort');
  assert.equal(foldLevelFor(short.parts), null, 'a short answer is not folded at all');
  const long = outline(`## One\n\n${body}\n### Under\n\n${body}\n## Two\n\n${body}`);
  assert.equal(foldLevelFor(long.parts), 2, 'level two hides the bodies, level one the headings');
});

test('a headingless answer is cut at a line boundary and never inside a fence', () => {
  const lines = Array.from({ length: 40 }, (_, line) => `line ${line + 1}`).join('\n');
  assert.equal(
    responseCut(lines),
    'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12\nline 13\nline 14\nline 15\nline 16\nline 17\nline 18\n'
      .length,
  );
  assert.equal(responseCut('short answer'), 'short answer'.length, 'a short answer is not cut');
  const fenced = ['open', '```', 'code', '```'].join('\n');
  assert.equal(responseCut(fenced), fenced.length, 'a fence that fits is not cut');
  const big = ['```', ...Array.from({ length: 40 }, (_, line) => `line ${line}`), '```'].join('\n');
  assert.equal(responseCut(big), 0, 'a block too big for the budget folds away as one unit');
});
