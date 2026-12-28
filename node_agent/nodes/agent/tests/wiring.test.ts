// The two numbers a setting is handed to, on their own: the model's compression pair and the cache's
// cap. Both are built once, so what matters is that a number saved afterwards is what they use from
// then on - the runtime tests for the same thing are in `settings.test.ts`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryScope } from './memory-scope.ts';
import { Cache, DEFAULT_CACHE_SIZE } from '../src/cache.ts';
import {
  CachedModel,
  COMPRESSION_OVERFLOW,
  COMPRESSION_THRESHOLD,
  COMPRESSION_TOKENS,
  CONTINUE_TEXT,
  FORGET_MESSAGE,
  wireTools,
} from '../src/model.ts';
import { DEFAULT_SETTINGS } from '../src/settings.ts';
import type { ChatReply, ChatRequest, Provider, StreamEvent, ToolSpec } from '../src/types.ts';

/** A provider whose every answer is cut off by its own output cap: each request is one round. */
class LengthProvider implements Provider {
  requests = 0;

  async chat(_request: ChatRequest): Promise<ChatReply> {
    return { content: '' };
  }

  async *stream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    this.requests += 1;
    yield { type: 'content', text: 'x' };
    yield { type: 'finish', reason: 'length' };
    yield { type: 'end' };
  }
}

/** A provider cut off once by its output cap, then answering: the second request is the continuation. */
class CutOnceProvider implements Provider {
  seen: ChatRequest[] = [];

  async chat(_request: ChatRequest): Promise<ChatReply> {
    return { content: '' };
  }

  async *stream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    this.seen.push(request);
    if (this.seen.length === 1) {
      yield { type: 'content', text: 'half an answer' };
      yield { type: 'finish', reason: 'length' };
    } else {
      yield { type: 'content', text: ', and the rest' };
      yield { type: 'finish', reason: 'stop' };
    }
    yield { type: 'end' };
  }
}

/** A provider that never answers: a model built to be looked at, not run. */
class QuietProvider implements Provider {
  async chat(_request: ChatRequest): Promise<ChatReply> {
    return { content: '' };
  }

  async *stream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    yield { type: 'content', text: '' };
    yield { type: 'end' };
  }
}

/** A history that keeps its units in a map, which is all a cache needs. */
const memoryHistory = memoryScope;

test('a model keeps the compression numbers it was built with, and takes new ones', () => {
  const model = new CachedModel(new QuietProvider());
  assert.equal(model.compressionThreshold, COMPRESSION_THRESHOLD, 'the package default');
  assert.equal(model.compressionThreshold, 128 * 1024);
  assert.equal(model.compressionTokens, COMPRESSION_TOKENS);
  assert.equal(model.compressionTokens, 32 * 1024);
  assert.equal(model.compressionOverflow, COMPRESSION_OVERFLOW);
  assert.equal(model.compressionOverflow, 32 * 1024);

  const given = new CachedModel(new QuietProvider(), {
    compressionThreshold: 4_096,
    compressionTokens: 1_024,
    compressionOverflow: 2_048,
  });
  assert.equal(given.compressionThreshold, 4_096, 'an option is what a model starts on');
  assert.equal(given.compressionTokens, 1_024);
  assert.equal(given.compressionOverflow, 2_048);

  given.setCompression(8_192, 2_048, 4_096);
  assert.equal(given.compressionThreshold, 8_192, 'and a saved set reaches it afterwards');
  assert.equal(given.compressionTokens, 2_048);
  assert.equal(given.compressionOverflow, 4_096, 'the overflow it was told to use');
});

test('the compression pair is what decides when the transcript is cut', async () => {
  const model = new CachedModel(new QuietProvider(), {
    compressionThreshold: 10_000,
    compressionTokens: 1_000,
  });
  await model.pushMessages([
    { role: 'user', content: 'a', usage: { total_tokens: 100 } },
    { role: 'assistant', content: 'b', usage: { total_tokens: 100 } },
  ]);
  model.cachedNumTokens = 5_000;
  await model.maybeCompress([]);
  assert.equal(model.messages.length, 2, 'under the threshold nothing is written');

  model.setCompression(1_000, 500, 500);
  await model.maybeCompress([]);
  assert.equal(
    model.messages.length,
    3,
    'over it, the notice that stands in for the cut is written',
  );
  const notice = model.messages.at(model.messages.length - 1);
  assert.equal(notice?.role, 'system', 'and it is the one system line a request gets');
  assert.notEqual(notice?.content, FORGET_MESSAGE.content, 'it is the notice, not the stand-in');
  assert.equal(
    model.activeMessages().filter((message) => message.role === 'system').length,
    1,
    'the request carries the notice and nothing else in front of the transcript',
  );
});

test('the compression notice quotes its two lines within the input cap, never more than SNIPPET_CHARS', async () => {
  const notice = '{count} earlier messages go. ' + 'n'.repeat(1_700);
  const quoteFor = async (cap: number | null): Promise<string> => {
    const model = new CachedModel(new QuietProvider(), {
      compressionThreshold: 1_000,
      compressionTokens: 250,
      compressionNotice: notice,
      maxInputLengthPerTurn: cap,
    });
    await model.pushMessages([
      { role: 'user', content: 'u'.repeat(20_000), usage: { total_tokens: 200 } },
      { role: 'assistant', content: 'a'.repeat(20_000), usage: { total_tokens: 200 } },
    ]);
    model.cachedNumTokens = 5_000;
    await model.maybeCompress([]);
    return String(model.messages.at(model.messages.length - 1)?.content ?? '');
  };

  const capped = await quoteFor(4_500);
  assert.ok(Array.from(capped).length <= 4_500, 'the whole notice fits the cap');
  assert.ok(
    capped.includes('u'.repeat(1_000)),
    'and it still quotes a good stretch of the first line',
  );
  assert.ok(capped.includes('a'.repeat(1_000)), 'and of the last');

  const wider = await quoteFor(8_192);
  assert.ok(Array.from(wider).length <= 8_192);
  assert.ok(
    wider.includes('u'.repeat(1_024)),
    'a cap wide enough quotes no more than SNIPPET_CHARS',
  );
  assert.ok(!wider.includes('u'.repeat(1_025)));

  const uncapped = await quoteFor(null);
  assert.ok(uncapped.includes('u'.repeat(1_024)), 'no cap keeps the fixed SNIPPET_CHARS');
});

test('a threshold of 0 never writes a compression notice', async () => {
  const model = new CachedModel(new QuietProvider(), {
    compressionThreshold: 0,
    compressionTokens: 1_000,
  });
  await model.pushMessages([
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
  ]);
  model.cachedNumTokens = 1_000_000;
  await model.maybeCompress([]);
  assert.equal(model.messages.length, 2, 'nothing was cut or announced');
});

test('a cache keeps the cap it was built with, and a new one lets go of what is past it', async () => {
  const cache = new Cache(3, memoryHistory());
  assert.equal(cache.maxSize, 3);
  await cache.add('one');
  await cache.add('two');
  await cache.add('three');
  assert.deepEqual(await cache.ids(), [1, 2, 3]);

  await cache.setMaxSize(1);
  assert.equal(cache.maxSize, 1, 'the cache that was already built takes the new cap');
  assert.deepEqual(await cache.ids(), [3], 'and the entries past it are gone');
  assert.equal(await cache.read(1), null);
  assert.equal((await cache.read(3))?.text, 'three');

  // The cap an `add` enforces from then on is the new one too.
  await cache.add('four');
  await cache.add('five');
  assert.deepEqual(await cache.ids(), [5]);
});

test('a cache refuses a cap it could not run on', async () => {
  const cache = new Cache(2, memoryHistory());
  await assert.rejects(() => cache.setMaxSize(0), /at least 1/);
  await assert.rejects(() => cache.setMaxSize(1.5), /whole number/);
  assert.equal(cache.maxSize, 2, 'a refused cap changes nothing');
});

test('the settings defaults are the numbers the model and the cache were already built with', () => {
  assert.equal(DEFAULT_SETTINGS.compressionThreshold, COMPRESSION_THRESHOLD);
  assert.equal(DEFAULT_SETTINGS.compressionTokens, COMPRESSION_TOKENS);
  assert.equal(DEFAULT_SETTINGS.compressionOverflow, COMPRESSION_OVERFLOW);
  assert.equal(DEFAULT_SETTINGS.cacheSize, DEFAULT_CACHE_SIZE);
  assert.equal(DEFAULT_CACHE_SIZE, 500);
  assert.equal(DEFAULT_SETTINGS.allowSpawn, true, 'a root agent starts allowed to spawn');
  assert.equal(DEFAULT_SETTINGS.allowAskUser, true, 'and allowed to ask');
  assert.equal(DEFAULT_SETTINGS.allow_node, true, 'and allowed to use node tools');
  assert.deepEqual(
    Object.keys(DEFAULT_SETTINGS).sort(),
    [
      'addMetaInfo',
      'allowAskUser',
      'allowSearchCache',
      'allowSpawn',
      'allow_node',
      'cachePageSize',
      'cacheSize',
      'compressionNotice',
      'compressionOverflow',
      'compressionThreshold',
      'compressionTokens',
      'continueNotice',
      'maxAgents',
      'maxCompletionTokens',
      'maxInputLengthPerTurn',
      'max_steps',
      'radicalForget',
    ],
    'and no field this release removed is among them',
  );
});

test('radical forget offers only read_all_tools, before and after a cut', () => {
  const readAll: ToolSpec = {
    type: 'function',
    function: {
      name: 'read_all_tools',
      description: 'Read every tool definition',
      parameters: { type: 'object', properties: {} },
    },
  };
  const real: ToolSpec[] = [
    readAll,
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the weather',
        parameters: { type: 'object', properties: {} },
      },
    },
  ];

  const model = new CachedModel(new QuietProvider(), { radicalForget: true });
  assert.equal(model.radicalForget, true, 'the option starts the switch on');
  model.setRadicalForget(false);
  assert.equal(model.radicalForget, false, 'and a saved setting can put it back off');
  assert.deepEqual(
    wireTools(real, 0, true),
    [readAll],
    'before a cut only read_all_tools is offered',
  );
  assert.deepEqual(
    wireTools(real, 1, true),
    [readAll],
    'after a cut read_all_tools is still the only tool offered',
  );
  assert.equal(wireTools(real, 0, false), real, 'with the flag off nothing is swapped');
  assert.deepEqual(
    wireTools(
      real.filter((tool) => tool.function.name !== 'read_all_tools'),
      0,
      true,
    ),
    [],
    'without read_all_tools there is nothing to offer before a cut',
  );
});

test('a continuation round spends the turn step budget like any other request', async () => {
  const provider = new LengthProvider();
  const model = new CachedModel(provider);
  let spent = 0;
  const round = await model.chatStream([], {
    beforeRound: () => {
      if (spent >= 2) return false;
      spent += 1;
      return true;
    },
  });
  assert.equal(provider.requests, 2, 'the first request and one continuation were made');
  assert.equal(spent, 2, 'both requests were charged to the turn');
  assert.equal(round.message.finish_reason, 'length', 'the cap-cut line is what the turn keeps');
});

test("a round cut off at the cap is asked to go on in the agent's own words", async () => {
  const provider = new CutOnceProvider();
  const model = new CachedModel(provider, { continueNotice: 'go on from where it stopped' });
  await model.chatStream([]);

  assert.equal(provider.seen.length, 2, 'the cut round was asked to go on');
  const second = provider.seen[1]!.messages.map((line) => String(line.content ?? ''));
  assert.ok(second.includes('go on from where it stopped'), 'the setting is what the model reads');
  assert.ok(!second.includes(CONTINUE_TEXT), 'and not the package default');

  const blank = new CachedModel(new QuietProvider());
  assert.equal(blank.continueNotice, CONTINUE_TEXT, 'a model that names none keeps the default');
  blank.setContinueNotice('still going');
  assert.equal(blank.continueNotice, 'still going', 'a save reaches a model already built');
});
