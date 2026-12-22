// The cache of trimmed lines: one history unit per entry, a counter of its own, a bounded size, and
// the two tools the model reads it back with.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryScope } from './memory-scope.ts';
import { Cache } from '../src/cache.ts';
import { ScriptedProvider } from './scripted_model.ts';
import { FakeNet, startAgent } from './harness.ts';

const memoryHistory = memoryScope;

test('an entry is written, read in slices, searched, and numbered across restarts', async () => {
  const history = memoryHistory();
  const cache = new Cache(3, history);
  const text = 'alpha beta gamma delta';
  const id = await cache.add(text);
  assert.equal(id, 1);
  const whole = await cache.read(id);
  assert.equal(whole?.text, text);
  assert.deepEqual([whole?.total, whole?.start, whole?.length], [text.length, 0, text.length]);
  // A read is a window of characters, the same one notes.read takes: offset and limit. The page
  // size is the default limit, so six characters here and an entry of four reads.
  cache.setPageSize(6);
  const slice = await cache.read(id, 6);
  assert.equal(slice?.text, 'beta g');
  assert.deepEqual([slice?.total, slice?.start, slice?.length], [text.length, 6, 6]);
  // Past the end is empty, not an error: the caller is simply done.
  assert.equal((await cache.read(id, 99))?.text, '');
  // A read may span more than the default limit.
  const span = await cache.read(id, 6, 12);
  assert.equal(span?.text, 'beta gamma d');
  assert.deepEqual([span?.start, span?.length], [6, 12]);
  await assert.rejects(() => cache.read(id, -1), /offset must be a whole number of characters/);
  await assert.rejects(() => cache.read(id, 0, 0), /limit must be a whole number of characters/);
  cache.setPageSize(8_192);
  assert.deepEqual(await cache.ids(), [1]);
  const matches = await cache.search(id, 'beta');
  assert.deepEqual(matches, [{ offset: 6, match: 'beta' }]);
  // The literal search answers the same shape, the way notes.search reads a plain query.
  assert.deepEqual(await cache.literal(id, 'gamma'), [{ offset: 11, match: 'gamma' }]);
  await assert.rejects(() => cache.search(id, '('), /not a valid regular expression/);

  // A second process continues the numbering rather than reusing it.
  const restarted = new Cache(3, history);
  await restarted.restore();
  assert.equal(await restarted.add('next'), 2);
});

test('the oldest entry leaves when one past the size arrives', async () => {
  const cache = new Cache(2, memoryHistory());
  await cache.add('one');
  await cache.add('two');
  const third = await cache.add('three');
  assert.equal(third, 3);
  assert.equal(await cache.read(1), null);
  assert.equal((await cache.read(3))?.text, 'three');
  assert.deepEqual(await cache.ids(), [2, 3]);
});

test('a cache with no history node still answers, and holds nothing', async () => {
  const cache = new Cache(5, null);
  assert.equal(cache.enabled, false);
  assert.equal(await cache.add('text'), 1);
  assert.equal(await cache.read(1), null);
  assert.deepEqual(await cache.ids(), []);
});

test('a trimmed line keeps its whole text in the cache and says where', async () => {
  const net = new FakeNet().withHistory();
  const agent = await startAgent({
    net,
    provider: new ScriptedProvider(),
    runtime: { maxInputPerTurn: 40 },
  });
  try {
    const runtime = agent.runtime;
    await runtime.ready();
    const long = 'x'.repeat(200);
    const [kept] = await runtime.shrink([long], 40);
    assert.match(kept, /<warning>Trimmed: over 40 chars/);
    // The warning says how many pages the entry is, so the model knows how much there is to
    // read before it asks for the first page.
    assert.match(kept, /Whole text \(200 characters\) is in cache entry \d+/);
    assert.match(kept, /read_cache reads 1000 characters a call, from an offset/);
    // A budget too small for the warning leaves no text at all, and says that too.
    assert.match(kept, /No room to keep any of the text here\./);
    const at = /cache entry (\d+)/.exec(kept);
    assert.ok(at !== null, 'the warning names the entry');
    assert.equal((await runtime.cache.read(Number(at[1])))?.text, long, 'nothing was thrown away');
  } finally {
    await agent.stop();
  }
});

test('several results share one cap, and only the over-long ones are trimmed', async () => {
  const net = new FakeNet().withHistory();
  const agent = await startAgent({
    net,
    provider: new ScriptedProvider(),
    runtime: { maxInputPerTurn: 1000 },
  });
  try {
    const runtime = agent.runtime;
    await runtime.ready();
    const short = 'a'.repeat(100);
    const long = 'b'.repeat(5000);
    const tiny = 'c'.repeat(80);
    const [keptShort, keptLong, keptTiny] = await runtime.shrink([short, long, tiny], 1000);
    // A result short enough to fit its even share is handed over whole: dividing the cap by the
    // number of calls would have trimmed these two for nothing.
    assert.equal(keptShort, short);
    assert.equal(keptTiny, tiny);
    // The room they left goes to the one that was over it, and the line says so.
    assert.ok((keptLong?.length ?? 0) <= 820, `the long result is ${keptLong?.length} characters`);
    assert.match(keptLong ?? '', /Whole text \(5000 characters\) is in cache entry \d+/);
    assert.match(keptLong ?? '', /820 chars is this result's share of the turn's 1000/);
  } finally {
    await agent.stop();
  }
});

test('a line that travels alone names no split', async () => {
  const net = new FakeNet().withHistory();
  const agent = await startAgent({
    net,
    provider: new ScriptedProvider(),
    runtime: { maxInputPerTurn: 40 },
  });
  try {
    const runtime = agent.runtime;
    await runtime.ready();
    const [kept] = await runtime.shrink(['z'.repeat(200)], 40);
    assert.doesNotMatch(kept, /sharing this turn/);
  } finally {
    await agent.stop();
  }
});

test('the trimmed line fits the cap it was handed, warning and separators included', async () => {
  const net = new FakeNet().withHistory();
  const agent = await startAgent({
    net,
    provider: new ScriptedProvider(),
    runtime: { maxInputPerTurn: 400 },
  });
  try {
    const runtime = agent.runtime;
    await runtime.ready();
    const long = 'w'.repeat(4000);
    const [kept] = await runtime.shrink([long], 400);
    // The head, the warning and the tail share one cap: a line that came back over it would be over
    // the limit the caller is trying to keep the model's input under.
    assert.ok(kept.length <= 400, `the line is ${kept.length} characters, over its 400`);
    assert.ok(kept.startsWith('w'));
    assert.ok(kept.endsWith('w'));
    assert.match(kept, /Whole text \(4000 characters\)/);
    // What was cut and what is left: head and tail stay, the middle goes.
    assert.match(kept, /The middle was cut out: the head and the tail are kept here\./);
  } finally {
    await agent.stop();
  }
});

test('the read_cache and search_cache tools answer the model', async () => {
  const net = new FakeNet().withHistory();
  const agent = await startAgent({ net, provider: new ScriptedProvider() });
  try {
    const runtime = agent.runtime;
    await runtime.ready();
    const id = await runtime.cache.add('needle in a haystack');
    const read = await runtime.env?.execute({
      id: 'call_1',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({ id }) },
    });
    assert.equal(read, 'needle in a haystack');
    // A read is the window notes.read takes: offset and limit in characters, and the same tail
    // saying where the piece stops and how long the whole text is.
    const second = await runtime.env?.execute({
      id: 'call_1b',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({ id, offset: 6, limit: 6 }) },
    });
    assert.equal(second, ' in a \n… (20 characters in all; this stops at character 12)');

    const searched = await runtime.env?.execute({
      id: 'call_2',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ id, query: 'hay' }) },
    });
    assert.deepEqual(JSON.parse(String(searched)), {
      docs: 1,
      hits: [{ id, chars: 20, matchCount: 1, matches: [{ offset: 12, match: 'hay' }] }],
    });
    // No id: every entry is searched, as notes.search searches every document.
    const everywhere = await runtime.env?.execute({
      id: 'call_2a',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ query: 'haystack' }) },
    });
    assert.equal(JSON.parse(String(everywhere)).docs, 1);
    // A query read literally that matches nothing names the other reading, as notes.search does.
    const literalMiss = await runtime.env?.execute({
      id: 'call_2b',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ query: 'n.edle' }) },
    });
    assert.equal(JSON.parse(String(literalMiss)).docs, 0);
    assert.match(String(literalMiss), /pass regex:true to search as a pattern/);
    const patternHit = await runtime.env?.execute({
      id: 'call_2c',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ query: 'n.edle', regex: true }) },
    });
    assert.deepEqual(JSON.parse(String(patternHit)).hits[0].matches, [{ offset: 0, match: 'needle' }]);

    const none = await runtime.env?.execute({
      id: 'call_3',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({ id: 99 }) },
    });
    assert.match(String(none), /no cache entry 99/);
    // The numbers the cache does hold come with the refusal, so a model that lost track of the
    // one it wanted does not turn the miss into a run of guesses.
    assert.match(String(none), /the entries it holds are 1/);
    // search_cache says the same about an entry that is not there, rather than answering []
    // (which would read as 'no match').
    const nothingFound = await runtime.env?.execute({
      id: 'call_3b',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ id: 99, query: 'hay' }) },
    });
    assert.match(String(nothingFound), /no cache entry 99/);
    assert.match(String(nothingFound), /the entries it holds are 1/);

    // The schema is the contract: an argument it does not name, or one of the wrong type, is
    // refused with the field named rather than dropped in silence.
    const stray = await runtime.env?.execute({
      id: 'call_4',
      type: 'function',
      function: {
        name: 'read_cache',
        arguments: JSON.stringify({ id, offset: 0, end: 1 }),
      },
    });
    assert.match(String(stray), /read_cache: unknown argument end/);
    assert.match(String(stray), /read_cache takes id, offset, limit/);

    // A number written as a string is the number it spells, and the call goes through.
    const asText = await runtime.env?.execute({
      id: 'call_5',
      type: 'function',
      function: {
        name: 'read_cache',
        arguments: JSON.stringify({ id: String(id), offset: '0' }),
      },
    });
    assert.equal(asText, 'needle in a haystack');

    // A string that is not a number is still refused, and the value is quoted back.
    const wrongType = await runtime.env?.execute({
      id: 'call_5b',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({ id: 'the first one' }) },
    });
    assert.match(String(wrongType), /read_cache: id must be an integer, not "the first one"/);

    // No id named: what the cache holds, newest first -- the shape notes.list gives its summaries
    // in, with the head of the text where a title would be.
    const listing = await runtime.env?.execute({
      id: 'call_6',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({}) },
    });
    assert.deepEqual(JSON.parse(String(listing)), [
      { id, chars: 20, head: 'needle in a haystack' },
    ]);

    const noArgs = await runtime.env?.execute({
      id: 'call_7',
      type: 'function',
      function: { name: 'read_all_tools', arguments: JSON.stringify({ verbose: true }) },
    });
    assert.match(String(noArgs), /read_all_tools: unknown argument verbose/);
    assert.match(String(noArgs), /no arguments/);
  } finally {
    await agent.stop();
  }
});
