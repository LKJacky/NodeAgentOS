// `msg` has two shapes: one message, or a list of them. What the provider is asked, what the
// transcript keeps, and what one message still does. The seam is the provider -- a test provider
// writes down every request -- so what is asserted here is what an endpoint would have received.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HistoryWindow } from '../src/history.ts';
import type { AgentStatus } from '../src/runtime.ts';
import type { ChatReply, ChatRequest, Message, Provider, StreamEvent } from '../src/types.ts';
import { startAgent } from './harness.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Wait for a condition the turn reaches on its own, and fail the test instead of hanging if it does
 *  not: a queued turn that never ends is a queued turn that proves nothing. */
async function until(condition: () => Promise<boolean>, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(5);
  }
  throw new Error(`the condition never held within ${ms}ms`);
}

/** A provider that writes down every request it is handed and answers with one word. */
class RecordingProvider implements Provider {
  readonly requests: ChatRequest[] = [];

  async chat(request: ChatRequest): Promise<ChatReply> {
    this.requests.push(request);
    return { content: 'not streamed' };
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(request);
    yield { type: 'content', text: 'ok' };
    yield { type: 'usage', usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } };
    yield { type: 'end' };
  }
}

/** One line as it went on the wire: what the provider may read of it. */
function wire(line: Message): { role: string; content: unknown } {
  return { role: line.role, content: line.content };
}

/** The `FROM`/`TIME` line the agent puts in front of every line it files. */
const NAMED = /^FROM: [^,]+, TIME: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\+08:00\n\n/;

/** The line without that prefix: the text the caller actually wrote. */
function unwrapped(line: Message): { role: string; content: unknown } {
  return { role: line.role, content: String(line.content).replace(NAMED, '') };
}

/** Every line says who handed it over -- one message and a list alike. */
function assertNamed(messages: readonly Message[]): void {
  for (const line of messages) assert.match(String(line.content), NAMED);
}

const PROMPT: Message[] = [
  { role: 'system', content: 'answer in one word' },
  { role: 'user', content: 'one' },
  { role: 'assistant', content: 'two' },
  { role: 'user', content: 'three' },
];

test('a list in msg is the exchange the model reads, line for line and in order', async () => {
  const provider = new RecordingProvider();
  const agent = await startAgent({ provider });
  try {
    const lines = (await agent.call('chat', { msg: PROMPT }, 'report')) as Message[];

    assert.equal(provider.requests.length, 1, 'one turn, one request');
    const sent = provider.requests[0] as ChatRequest;
    assertNamed(sent.messages);
    assert.deepEqual(
      sent.messages.map(unwrapped),
      PROMPT,
      'every line, in order, as it was written',
    );

    // The answer is what the turn added: the lines the caller wrote are not handed back.
    assert.deepEqual(lines.map(wire), [{ role: 'assistant', content: 'ok' }]);

    const history = (await agent.call('history', {})) as HistoryWindow;
    assertNamed(history.messages.slice(0, PROMPT.length));
    assert.deepEqual(
      history.messages.map(unwrapped),
      [...PROMPT, { role: 'assistant', content: 'ok' }],
      'the transcript keeps the lines as they came in, then the answer',
    );
  } finally {
    await agent.stop();
  }
});

test('every line of a list is named after the caller, and keeps its text', async () => {
  const provider = new RecordingProvider();
  const agent = await startAgent({ provider });
  try {
    const prompt: Message[] = [
      { role: 'user', content: 'FROM: nobody, TIME: never\n\n  keep  the  spacing\n' },
      { role: 'assistant', content: 'and this' },
    ];
    await agent.call('chat', { msg: prompt }, 'report');
    const sent = provider.requests[0] as ChatRequest;
    assertNamed(sent.messages);
    assert.deepEqual(sent.messages.map(unwrapped), prompt, 'the text is kept as it was written');
    const history = (await agent.call('history', {})) as HistoryWindow;
    assert.deepEqual(history.messages.slice(0, 2).map(unwrapped), prompt);
  } finally {
    await agent.stop();
  }
});

test('a list of one is named like any other line', async () => {
  const provider = new RecordingProvider();
  const agent = await startAgent({ provider });
  try {
    await agent.call('chat', { msg: [{ role: 'user', content: 'hi' }] }, 'report');
    const sent = provider.requests[0] as ChatRequest;
    assertNamed(sent.messages);
    assert.deepEqual(sent.messages.map(unwrapped), [{ role: 'user', content: 'hi' }]);
  } finally {
    await agent.stop();
  }
});

test("one message is still one line of this agent's own conversation", async () => {
  const provider = new RecordingProvider();
  const agent = await startAgent({ provider });
  try {
    const lines = (await agent.call('chat', { msg: { content: 'hello' } }, 'report')) as Message[];
    const sent = provider.requests[0] as ChatRequest;
    assert.equal(sent.messages.length, 1);
    assert.match(
      String(sent.messages[0]?.content),
      /^FROM: report, TIME: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\+08:00\n\nhello$/,
      'the caller is still named in front of the line',
    );
    assert.ok((sent.tools ?? []).length > 0, 'a turn still offers its tools');
    assert.deepEqual(lines.map(wire), [{ role: 'assistant', content: 'ok' }]);
  } finally {
    await agent.stop();
  }
});

test('a list without waiting is a turn of its own, and the answer lands when it ends', async () => {
  const provider = new RecordingProvider();
  const agent = await startAgent({ provider });
  try {
    assert.equal(await agent.call('chat_no_wait', { msg: PROMPT }), 'queued');
    // The turn runs behind the answer, so wait for it the way a caller would: until it is over.
    await until(
      async () =>
        (((await agent.call('status', {})) as AgentStatus).state === 'idle' &&
          ((await agent.call('history', {})) as HistoryWindow).total) ===
        PROMPT.length + 1,
    );
    const history = (await agent.call('history', {})) as HistoryWindow;
    assertNamed(history.messages.slice(0, PROMPT.length));
    assert.deepEqual(history.messages.map(unwrapped), [
      ...PROMPT,
      { role: 'assistant', content: 'ok' },
    ]);
    assert.equal(provider.requests.length, 1, 'a list queued behind it is one request');
  } finally {
    await agent.stop();
  }
});

test('a msg the agent cannot read as a message is refused before any turn runs', async () => {
  const provider = new RecordingProvider();
  const agent = await startAgent({ provider });
  try {
    await assert.rejects(agent.call('chat', { msg: [] }), /at least one message/);
    await assert.rejects(
      agent.call('chat', { msg: [{ role: 'user', content: 3 }] }),
      /message 0: .*content/,
    );
    await assert.rejects(
      agent.call('chat', { msg: [{ role: 'nobody', content: 'x' }] }),
      /message 0: unknown message role/,
    );
    await assert.rejects(
      agent.call('chat', { msg: [{ role: 'user', content: 'x' }, 7] }),
      /message 1: a chat message must be an object/,
    );
    await assert.rejects(agent.call('chat', { msg: 'hello' }), /a chat message must be an object/);
    await assert.rejects(agent.call('chat', {}), /needs content as a string/);
    assert.equal(provider.requests.length, 0, 'a refused call reaches no model');
  } finally {
    await agent.stop();
  }
});
