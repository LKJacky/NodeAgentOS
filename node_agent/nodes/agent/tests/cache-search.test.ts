// The cache's search after the engine moved to RE2 (`re2js`): linear time instead of backtracking,
// with the answers the old `RegExp` gave -- offsets and matched text -- and the flags `notes.search`
// compiles its pattern with: case-insensitive, ^ $ at line boundaries.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryScope } from './memory-scope.ts';
import { Cache, type CacheMatch } from '../src/cache.ts';

/** A history that keeps units in memory: enough for a cache to hold what it is told to hold. */
const memoryHistory = memoryScope;

/** What the search answered before the move: `RegExp` with g, i and m -- the flags the pattern is
 *  read with now. It is the reference the RE2 answer is compared against, so a change of engine
 *  shows up as a diff. */
function referenceSearch(text: string, pattern: string): CacheMatch[] {
  return [...text.matchAll(new RegExp(pattern, 'gim'))].map((match) => ({
    offset: match.index ?? 0,
    match: match[0],
  }));
}

test('search answers what the backtracking engine answered: same offsets, same matched text', async () => {
  const cache = new Cache(3, memoryHistory());
  const texts = [
    'alpha beta gamma delta beta',
    'hay\nhay haystack',
    '\u{1f600}abc\u{1f600} abc',
    'a'.repeat(40),
  ];
  const patterns = ['beta', 'h?ay', 'a|b', '\\w+', '\\s', 's+t', 'x*', 'y*', '^alpha'];

  for (const text of texts) {
    const id = await cache.add(text);
    for (const pattern of patterns) {
      assert.deepEqual(
        await cache.search(id, pattern),
        referenceSearch(text, pattern),
        `${pattern} over ${JSON.stringify(text)}`,
      );
    }
  }
});

test('search keeps every match, the trailing empty one included', async () => {
  const cache = new Cache(2, memoryHistory());
  const id = await cache.add('abc');

  // `b*` matches empty, then `b`, then empty at the end: the last empty match is an answer too.
  assert.deepEqual(
    (await cache.search(id, 'b*')).map((match) => [match.offset, match.match]),
    [
      [0, ''],
      [1, 'b'],
      [2, ''],
      [3, ''],
    ],
  );
  assert.deepEqual(await cache.search(id, 'absent'), []);
  assert.deepEqual(await cache.search(id, '^z'), []);
});

test('search refuses a pattern RE2 cannot run, naming the piece it stopped on', async () => {
  const cache = new Cache(2, memoryHistory());
  const id = await cache.add('alpha beta');

  await assert.rejects(
    () => cache.search(id, '('),
    /query is not a valid regular expression: error parsing regexp: missing closing \)/,
  );
  const refused: Record<string, RegExp> = {
    '(a)\\1': /invalid escape sequence/,
    'alpha(?= beta)': /invalid or unsupported Perl syntax/,
    '(?<=alpha) beta': /invalid named capture/,
    '(?>alpha)': /invalid or unsupported Perl syntax/,
  };
  for (const [pattern, why] of Object.entries(refused)) {
    await assert.rejects(
      () => cache.search(id, pattern),
      (error: Error) => {
        assert.match(error.message, /^query is not a valid regular expression: /, pattern);
        assert.match(error.message, why, pattern);
        return true;
      },
    );
  }

  // A refusal is decided before the worker starts, so nothing is left running behind it.
  const started = process.hrtime.bigint();
  await assert.rejects(() => cache.search(id, '(?=x)'), /not a valid regular expression/);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 500);
});

test('RE2-only syntax works: inline flags and multiline', async () => {
  const cache = new Cache(2, memoryHistory());
  const id = await cache.add('Alpha\nalpha');

  // Case-insensitive, as notes.search reads a pattern: both lines match, whatever their case.
  assert.deepEqual(
    (await cache.search(id, 'alpha')).map((match) => match.offset),
    [0, 6],
  );
  assert.deepEqual(
    (await cache.search(id, '^alpha')).map((match) => match.offset),
    [0, 6],
  );
  // A dot still stops at a newline unless `(?s)` says otherwise: nothing bridges the line break.
  assert.deepEqual(
    (await cache.search(id, 'pha.al')).map((match) => match.offset),
    [],
  );
  assert.deepEqual(
    (await cache.search(id, '(?s)pha.al')).map((match) => match.offset),
    [2],
  );
});

test('a catastrophic pattern is linear in the text, and the worker budget is still there', async () => {
  const cache = new Cache(2, memoryHistory());
  const text = `${'a'.repeat(200_000)}!`;
  const id = await cache.add(text);

  const started = process.hrtime.bigint();
  assert.deepEqual(await cache.search(id, '(a+)+$'), []);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  // 200 000 characters under `(a+)+$`: a backtracking engine would still be going.
  assert.ok(ms < 1500, `search took ${ms}ms on 200 000 characters`);

  // The second line of defence is not gone: a one millisecond budget still kills the thread and
  // comes back as the budget's own error, not as an answer.
  await assert.rejects(
    () => cache.search(id, 'a', 1),
    /took longer than 0\.001s on cache entry \d+/,
  );
});
