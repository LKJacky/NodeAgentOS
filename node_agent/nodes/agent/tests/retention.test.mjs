// One rule, two copies: the node assembles an answer with `src/stream.ts` (to answer `stream`) and the
// page assembles it with `src/ui/model.ts` (to draw the tail). They are run against the same deltas
// here, because a page that disagreed with its node would draw a tail the transcript does not match.
//
// The old page also kept its own window of the transcript and let idle pages go; that half is gone
// with the React rewrite: a page reads a window from `history` and keeps what it read, so the cap is
// the node's own `HISTORY_MAX`, not a number the page chose.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamAssembly } from '../src/stream.ts';
import { accept, applyDelta, draft, startOf } from '../src/ui/model.ts';

test('the page and the node assemble the same answer out of the same deltas', () => {
  const deltas = [
    { seq: 1, reasoning_content: 'hmm' },
    { seq: 2, content: 'one ' },
    { seq: 3, content: 'two' },
    { seq: 4, tool_calls: [{ index: 0, id: 'c1', name: 'shell', arguments: '{"a"' }] },
    { seq: 5, tool_calls: [{ index: 0, arguments: ':1}' }] },
  ];
  const node = new StreamAssembly('s1', 'agent', 'm1');
  let page = draft('assistant');
  let state = startOf({ id: 's1', messageId: 'm1', role: 'assistant', seq: 0 });
  for (const delta of deltas) {
    const event = { type: 'stream_delta', id: 's1', agent: 'agent', messageId: 'm1', ...delta };
    const accepted = accept(state, event);
    assert.equal(accepted.apply, true, `the page accepts seq ${delta.seq}`);
    state = accepted.state;
    page = applyDelta(page, event);
    node.apply(event);
  }
  node.seq = state.seq;
  assert.deepEqual(
    JSON.parse(JSON.stringify(page)),
    JSON.parse(JSON.stringify(node.message())),
    'the same line, field for field',
  );
  assert.equal(node.state().seq, state.seq, 'and the same seq');
});
