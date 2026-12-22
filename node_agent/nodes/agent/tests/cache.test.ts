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
  // A read is one page, and the page size is the cache's own: six characters here, so the
  // entry is cut into four pages and the second one starts at 6.
  cache.setPageSize(6);
  const slice = await cache.read(id, 1);
  assert.equal(slice?.text, 'beta g');
  assert.deepEqual(
    [slice?.total, slice?.start, slice?.length, slice?.page, slice?.pages],
    [text.length, 6, 6, 1, 4],
  );
  // Past the last page is empty, not an error: the caller is simply done.
  assert.equal((await cache.read(id, 9))?.text, '');
  // A read may span pages, and "start" is a page number, not a character offset.
  const span = await cache.read(id, 1, 2);
  assert.equal(span?.text, 'beta gamma d');
  assert.deepEqual([span?.start, span?.length, span?.page], [6, 12, 1]);
  await assert.rejects(() => cache.read(id, -1), /start must be a whole page number/);
  await assert.rejects(() => cache.read(id, 0, 0), /length must be a whole number of pages/);
  cache.setPageSize(8_192);
  assert.deepEqual(await cache.ids(), [1]);
  const matches = await cache.search(id, 'beta', 2);
  assert.deepEqual(matches, [{ entry: 1, position: 6, page: 0, endPage: 0, text: 'a beta g' }]);
  await assert.rejects(() => cache.search(id, '(', 2), /not a valid regular expression/);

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
    assert.match(kept, /1 page of 1000 chars, read_cache reads 1 page a call/);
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
      function: {
        name: 'read_cache',
        arguments: JSON.stringify({ entry: id }),
      },
    });
    assert.equal(
      read,
      'cache entry 1: 1 page; this read covers pages 0..0; ' +
        'that is the last page\n\nneedle in a haystack',
    );
    // The next page is asked for by number, and the tool says whether another one follows.
    runtime.cache.setPageSize(6);
    const second = await runtime.env?.execute({
      id: 'call_1b',
      type: 'function',
      function: {
        name: 'read_cache',
        arguments: JSON.stringify({ entry: id, start_page: 1, num_pages: 1 }),
      },
    });
    assert.equal(
      second,
      'cache entry 1: 4 pages; this read covers pages 1..1; ' +
        'read on with start_page: 2\n\n in a ',
    );
    runtime.cache.setPageSize(8_192);
    const searched = await runtime.env?.execute({
      id: 'call_2',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ entry: id, query: 'hay' }) },
    });
    assert.deepEqual(JSON.parse(String(searched)), [
      { entry: id, position: 12, page: 0, endPage: 0, text: 'needle in a haystack' },
    ]);
    // With a smaller page, a match found late in the text says which page to read.
    runtime.cache.setPageSize(6);
    const paged = await runtime.env?.execute({
      id: 'call_2b',
      type: 'function',
      function: { name: 'search_cache', arguments: JSON.stringify({ entry: id, query: 'hay' }) },
    });
    assert.deepEqual(JSON.parse(String(paged)), [
      { entry: id, position: 12, page: 2, endPage: 2, text: 'needle in a haystack' },
    ]);
    runtime.cache.setPageSize(8_192);
    const none = await runtime.env?.execute({
      id: 'call_3',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({ entry: 99 }) },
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
      function: { name: 'search_cache', arguments: JSON.stringify({ entry: 99, query: 'hay' }) },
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
        arguments: JSON.stringify({ entry: id, start_page: 0, end: 1 }),
      },
    });
    assert.match(String(stray), /read_cache: unknown argument end/);
    assert.match(String(stray), /read_cache takes entry, start_page, num_pages/);

    // A number written as a string is the number it spells, and the call goes through.
    const asText = await runtime.env?.execute({
      id: 'call_5',
      type: 'function',
      function: {
        name: 'read_cache',
        arguments: JSON.stringify({ entry: String(id), start_page: '0' }),
      },
    });
    assert.match(String(asText), /cache entry 1: 1 page; this read covers pages 0\.\.0/);

    // A string that is not a number is still refused, and the value is quoted back.
    const wrongType = await runtime.env?.execute({
      id: 'call_5b',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({ entry: 'the first one' }) },
    });
    assert.match(String(wrongType), /read_cache: entry must be an integer, not "the first one"/);

    // No entry named: the listing the description promises -- what is held, newest first, with
    // each text's length and its head -- so a model can find the entry it wants.
    const listing = await runtime.env?.execute({
      id: 'call_6',
      type: 'function',
      function: { name: 'read_cache', arguments: JSON.stringify({}) },
    });
    assert.match(String(listing), /1 entry in the cache \(newest first\)/);
    assert.match(String(listing), /entry 1: \d+ chars, 1 page -- needle in a haystack/);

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
