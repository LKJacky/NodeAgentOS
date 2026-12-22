import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeManifestOfPackage } from '@node-agent/sdk';
import {
  NotesNode,
  NAMES,
  type GetResult,
  type Memo,
  type Result,
  type Summary,
} from '../src/index.ts';
import {
  Caller,
  Fixture,
  joinNotes,
  startHistory,
  storeFor,
  testContext,
  type TestHistory,
} from './support.ts';

/** The notes node, a history node and a caller on one bus, all in one user's directory. */
async function withNotes<T>(
  database: string,
  run: (caller: Caller, history: TestHistory) => Promise<T>,
): Promise<T> {
  const fixture = await Fixture.open();
  const history = await startHistory(fixture, database);
  const notes = await joinNotes(fixture);
  const caller = await Caller.join(fixture);
  try {
    return await run(caller, history);
  } finally {
    await caller.close();
    await notes.stop();
    await history.close();
    await fixture.close();
  }
}

test('notes content survives a restart through history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-agent-notes-'));
  const database = join(directory, 'history.sqlite');
  try {
    await withNotes(database, async (caller, history) => {
      const added = await caller.call('notes.add', { title: 'durable', text: 'saved body' });
      assert.equal(added.ok, true);

      // One add: the document's own unit, and the index that now names it.
      const indexAfterAdd = history.store.load('default', 'notes', 'memos');
      const memoAfterAdd = history.store.load('default', 'notes', 'memos.1');
      assert.deepEqual(indexAfterAdd?.meta, { ids: [1], nextId: 2 });
      assert.equal(indexAfterAdd?.revision, 1);
      assert.equal(memoAfterAdd?.revision, 1);

      // A rewrite touches the document's unit and nothing else: the index is not written at all.
      const updated = await caller.call('notes.rewrite', { id: 1, text: 'updated body' });
      assert.equal(updated.ok, true);
      assert.equal(history.store.load('default', 'notes', 'memos')?.revision, 1);
      assert.equal(history.store.load('default', 'notes', 'memos.1')?.revision, 2);
    });

    await withNotes(database, async (caller, history) => {
      const listed = await caller.call('notes.list', {});
      assert.equal(listed.ok, true);
      const durable = (listed.value as Summary[]).find((memo) => memo.title === 'durable');
      assert.ok(durable);
      // `list` hands out summaries; the body is a `read` away, and this is that read.
      assert.equal((await caller.call('notes.read', { id: durable.id })).value, 'updated body');
      // `get` is the entry: the body cut to its first ten characters, and its length.
      assert.equal((await caller.call('notes.get', { id: durable.id })).value.chars, 12);

      assert.equal((await caller.call('notes.delete', { id: 1 })).ok, true);
      assert.equal(history.store.load('default', 'notes', 'memos.1'), null);
      assert.deepEqual(history.store.load('default', 'notes', 'memos')?.meta, {
        ids: [],
        nextId: 2,
      });
    });

    await withNotes(database, async (caller) => {
      const listed = await caller.call('notes.list', {});
      assert.equal(listed.ok, true);
      assert.equal(
        (listed.value as Memo[]).some((memo) => memo.id === 1),
        false,
      );
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('notes migrates a whole-list snapshot to incremental units', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-agent-notes-legacy-'));
  const database = join(directory, 'history.sqlite');
  // Written before tags and incremental units existed: one whole-list snapshot, no tag field.
  storeFor(database).save('default', 'notes', 'memos', {
    memos: [{ id: 7, title: 'legacy', text: 'old snapshot', at: '2026-01-01T00:00:00.000Z' }],
    nextId: 8,
  });

  try {
    await withNotes(database, async (caller, currentHistory) => {
      const listed = await caller.call('notes.list', {});
      assert.equal((listed.value as Summary[])[0]?.title, 'legacy');
      // Written before any of this existed, so it reads as "no tag" instead of failing the store.
      assert.equal((listed.value as Summary[])[0]?.tag, '');
      assert.deepEqual(currentHistory.store.load('default', 'notes', 'memos')?.meta, {
        ids: [7],
        nextId: 8,
      });
      assert.equal(currentHistory.store.load('default', 'notes', 'memos.7')?.revision, 1);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a bus with no history node says so, instead of failing somewhere deep', async () => {
  const fixture = await Fixture.open();
  const notes = await joinNotes(fixture);
  const caller = await Caller.join(fixture);
  try {
    const listed = await caller.call('notes.list', {});
    assert.equal(listed.ok, false);
    assert.match(String(listed.error), /notes keeps every document in the history node/);
    assert.match(String(listed.error), /no such node for user: history/);

    const added = await caller.call('notes.add', { title: 'nowhere' });
    assert.equal(added.ok, false);
    assert.match(String(added.error), /notes keeps every document in the history node/);
  } finally {
    await caller.close();
    await notes.stop();
    await fixture.close();
  }
});

/** The id of the document with this title, found instead of assumed: the store starts empty. */
async function idOf(caller: Caller, title: string): Promise<number> {
  const listed = await caller.call('notes.list', {});
  assert.equal(listed.ok, true);
  const found = (listed.value as Summary[]).find((memo) => memo.title === title);
  assert.ok(found, `no document titled ${title}`);

  return found.id;
}

/** A node, its store and a caller — the short form the read/edit tests below need. Every document
 *  lives in the history node, so there is one on this bus too: a store with no history node has
 *  nowhere to keep anything. */
async function withCaller<T>(run: (caller: Caller) => Promise<T>): Promise<T> {
  const fixture = await Fixture.open();
  const history = await startHistory(fixture);
  const notes = await joinNotes(fixture);
  const caller = await Caller.join(fixture);
  try {
    return await run(caller);
  } finally {
    await caller.close();
    await notes.stop();
    await history.close();
    await fixture.close();
  }
}

test('a document says which revision it is at, and a write can insist on one', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'versioned', text: 'first' });
    const id = await idOf(caller, 'versioned');

    const first = await caller.call('notes.get', { id });
    assert.equal((first.value as Memo & { revision: number }).revision, 1);

    // A write that names the revision it read goes through, and answers with the new one.
    const written = await caller.call('notes.rewrite', {
      id,
      text: 'second',
      expectedRevision: 1,
    });
    assert.equal(written.value, `rewrote id=${id} rev=2: versioned (chars=6)`);

    // The same revision again is a conflict: nothing is written, and the answer says which revision
    // it found — the number a caller sends to overwrite on purpose.
    const stale = await caller.call('notes.rewrite', {
      id,
      text: 'third',
      expectedRevision: 1,
    });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /^conflict: memo id=/);
    assert.match(stale.error, /expected revision 1, found 2/);
    assert.match(stale.error, /expectedRevision=2 to overwrite/);
    assert.equal((await caller.call('notes.read', { id })).value, 'second');

    // Overwriting on purpose is the same write with the revision the conflict named.
    const overwritten = await caller.call('notes.rewrite', {
      id,
      text: 'third',
      expectedRevision: 2,
    });
    assert.equal(overwritten.value, `rewrote id=${id} rev=3: versioned (chars=5)`);

    // A write that names no revision stays unconditional: a model that was told to change a
    // document is not made to read it twice first.
    assert.equal((await caller.call('notes.rewrite', { id, text: 'fourth' })).ok, true);
    assert.equal((await caller.call('notes.get', { id })).value.text, 'fourth');

    // The revision is not a string the wire may talk us into: it is a whole number, zero or more.
    const silly = await caller.call('notes.rewrite', { id, text: 'x', expectedRevision: '2' });
    assert.equal(silly.ok, false);
    // A malformed call is answered with the whole shape of the call it should have been.
    assert.equal(
      silly.error,
      'expectedRevision wants a whole number, zero or more -- call it as: notes.rewrite ' +
        '{"id": number, "title"?: string, "text"?: string, "tag"?: string, "expectedRevision"?: integer}',
    );
    assert.equal(
      (await caller.call('notes.rewrite', { id, text: 'x', expectedRevision: -1 })).error,
      silly.error,
    );

    // A document that is not there is not a conflict — there is nothing to have moved on.
    const missing = await caller.call('notes.rewrite', { id: 999, text: 'x', expectedRevision: 1 });
    assert.equal(missing.error, 'no memo with id=999');
  });
});

test('a malformed call is refused with the whole shape of the call it should have been', async () => {
  await withCaller(async (caller) => {
    const wrongId = await caller.call('notes.get', { id: '3' });
    assert.equal(wrongId.ok, false);
    assert.equal(wrongId.error, 'id wants an integer -- call it as: notes.get {"id": number}');

    const badQuery = await caller.call('notes.search', { query: 5 });
    assert.equal(
      badQuery.error,
      'query wants a string -- call it as: notes.search {"query": string, "regex"?: boolean, "tag"?: string, "id"?: integer}',
    );

    // `query` is required, and leaving it out is refused like any other missing argument instead of
    // quietly answering with every document.
    const noQuery = await caller.call('notes.search', {});
    assert.equal(noQuery.ok, false);
    assert.equal(
      noQuery.error,
      'query wants a string -- call it as: notes.search {"query": string, "regex"?: boolean, "tag"?: string, "id"?: integer}',
    );

    // `rewrite` with nothing to rewrite is a refusal, not a write that bumps the revision.
    const noFields = await caller.call('notes.rewrite', { id: 1 });
    assert.equal(noFields.ok, false);
    assert.equal(
      noFields.error,
      'rewrite wants a title, text or tag to change -- call it as: notes.rewrite ' +
        '{"id": number, "title"?: string, "text"?: string, "tag"?: string, "expectedRevision"?: integer}',
    );

    const noTitle = await caller.call('notes.add', {});
    assert.equal(
      noTitle.error,
      'title wants a string -- call it as: notes.add {"title": string, "text"?: string, "tag"?: string}',
    );

    const noText = await caller.call('notes.append', { id: 1 });
    assert.equal(
      noText.error,
      'text wants a string -- call it as: notes.append ' +
        '{"id": number, "text": string, "expectedRevision"?: integer}',
    );

    const noOld = await caller.call('notes.edit', { id: 1 });
    assert.equal(
      noOld.error,
      'old wants a string -- call it as: notes.edit ' +
        '{"id": number, "old": string, "new"?: string, "regex"?: boolean, "replaceAll"?: boolean, "expectedRevision"?: integer}',
    );
  });
});

test('notes reads a document from a character offset, at most limit characters', async () => {
  await withCaller(async (caller) => {
    const text = 'one\ntwo\nthree\nfour';
    assert.equal((await caller.call('notes.add', { title: 'lines', text })).ok, true);
    const id = await idOf(caller, 'lines');

    // `offset` and `limit` are characters — the same unit `search` reports — and a read that stops
    // short says where it stopped.
    const middle = await caller.call('notes.read', { id, offset: 4, limit: 3 });
    assert.equal(
      middle.value,
      `two\n… (${text.length} characters in all; this stops at character 7)`,
    );
    const head = await caller.call('notes.read', { id, limit: 2 });
    assert.equal(head.value, `on\n… (${text.length} characters in all; this stops at character 2)`);
    // The last chunk is the rest, so there is nothing left to say about characters.
    assert.equal((await caller.call('notes.read', { id, offset: 14 })).value, 'four');
    // No offset and no limit is the whole document, in one answer.
    assert.equal((await caller.call('notes.read', { id })).value, text);
    // An offset past the end is an empty answer, not an error.
    assert.equal((await caller.call('notes.read', { id, offset: 99 })).value, '');
    assert.equal((await caller.call('notes.read', { id: 999 })).ok, false);

    // A hit's offset is an offset `read` takes: search says where, and read from there starts on
    // the hit.
    const found = (await caller.call('notes.search', { query: 'three' })).value as Result;
    const at = found.hits[0].matches[0].offset;
    assert.equal(text.slice(at, at + 'three'.length), 'three');
    assert.equal((await caller.call('notes.read', { id, offset: at })).value, 'three\nfour');
    // A limit that cuts the text short is marked; a limit that reaches the end is not.
    assert.equal(
      (await caller.call('notes.read', { id, offset: at, limit: 5 })).value,
      `three\n… (${text.length} characters in all; this stops at character ${at + 5})`,
    );
    assert.equal(
      (await caller.call('notes.read', { id, offset: at, limit: text.length - at })).value,
      'three\nfour',
    );
  });
});

test('notes edit replaces literal text by default, and answers with what it did or did not find', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'edit me', text: 'alpha\nbeta\nalpha' });
    const id = await idOf(caller, 'edit me');

    const edited = await caller.call('notes.edit', { id, old: 'beta', new: 'BETA' });
    assert.equal(edited.value, `edited id=${id} rev=2 (1 replacement): edit me (chars=16)`);

    // `old` is the text as it stands: what is not there is not found, and the complaint says how
    // it was read -- naming the other reading only as a hint, never as work done for the caller.
    const nothing = await caller.call('notes.edit', { id, old: 'gamma', new: 'x' });
    assert.equal(nothing.ok, false);
    assert.equal(
      nothing.error,
      `there is no such text in the document id=${id} (old was read literally; pass regex:true for a pattern)`,
    );

    const twice = await caller.call('notes.edit', { id, old: 'alpha', new: 'ALPHA' });
    assert.equal(twice.ok, false);
    assert.equal(
      twice.error,
      `old appears 2 times in the document id=${id} at offsets 0, 11: give more context, or pass replaceAll:true`,
    );

    const both = await caller.call('notes.edit', {
      id,
      old: 'alpha',
      new: 'ALPHA',
      replaceAll: true,
    });
    assert.equal(both.value, `edited id=${id} rev=3 (2 replacements): edit me (chars=16)`);
    assert.equal((await caller.call('notes.read', { id })).value, 'ALPHA\nBETA\nALPHA');

    // No `new` at all deletes the match, which is what a document needs and a file rarely does.
    const removed = await caller.call('notes.edit', { id, old: 'BETA\n' });
    assert.equal(removed.value, `edited id=${id} rev=4 (1 replacement): edit me (chars=11)`);
    assert.equal((await caller.call('notes.read', { id })).value, 'ALPHA\nALPHA');

    const empty = await caller.call('notes.edit', { id, old: '', new: 'x' });
    assert.equal(
      empty.error,
      'edit needs the old text to replace (old cannot be empty) -- call it as: notes.edit ' +
        '{"id": number, "old": string, "new"?: string, "regex"?: boolean, "replaceAll"?: boolean, ' +
        '"expectedRevision"?: integer}',
    );
  });
});

test('notes edit reads old as an RE2 regular expression: . is any character and ( ) group', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'call', text: 'call f(x) and g(x)' });
    const id = await idOf(caller, 'call');

    // The characters a regex reads as syntax have to be escaped to mean themselves: `f(x)` is
    // written `f\(x\)`, and `.` is any one character — `g.x` finds `g(x)`.
    const literal = await caller.call('notes.edit', {
      id,
      old: 'f\\(x\\)',
      new: 'f(y)',
      regex: true,
    });
    assert.equal(literal.value, `edited id=${id} rev=2 (1 replacement): call (chars=18)`);
    assert.equal((await caller.call('notes.read', { id })).value, 'call f(y) and g(x)');

    // `$&` is the whole match, so an edit can put back what the pattern found.
    const anyChar = await caller.call('notes.edit', { id, old: 'g.x', new: 'G($&)', regex: true });
    assert.equal(anyChar.value, `edited id=${id} rev=3 (1 replacement): call (chars=21)`);
    assert.equal((await caller.call('notes.read', { id })).value, 'call f(y) and G(g(x))');
  });
});

test('notes edit puts a captured group back as $1, and keeps a $ that names no group', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'name', text: 'ada lovelace' });
    const id = await idOf(caller, 'name');

    // `new` is expanded the way String.prototype.replace expands it — the mode re2js's matcher
    // works in: `$1` and `$2` are the groups a pattern captured, `$&` the whole match.
    const swapped = await caller.call('notes.edit', {
      id,
      old: '(\\w+) (\\w+)',
      new: '$2 $1',
      regex: true,
    });
    assert.equal(swapped.value, `edited id=${id} rev=2 (1 replacement): name (chars=12)`);
    assert.equal((await caller.call('notes.read', { id })).value, 'lovelace ada');

    const dollars = await caller.call('notes.edit', {
      id,
      old: 'ada',
      new: '$$ada [$5]',
      regex: true,
    });
    assert.equal(dollars.value, `edited id=${id} rev=3 (1 replacement): name (chars=18)`);
    // `$$` is the `$` it stands for; `$5` names no group, so it is kept as typed.
    assert.equal((await caller.call('notes.read', { id })).value, 'lovelace $ada [$5]');
  });
});

test('notes edit folds case, reads ^ per line, and stops . at the newline', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'lines', text: 'todo: one\nTODO: two\ndone' });
    const id = await idOf(caller, 'lines');

    // Case folds the way `search` folds it, so both lines are the same word to the edit.
    const twice = await caller.call('notes.edit', { id, old: 'todo', new: 'done', regex: true });
    assert.equal(twice.ok, false);
    assert.match(twice.error ?? '', /old appears 2 times/);

    // MULTILINE: `^` is the start of a line, so the two lines that begin with `todo` match — in
    // either case — and `$&` hands the match back the way the document spelled it.
    const starts = await caller.call('notes.edit', {
      id,
      old: '^todo',
      new: '[$&]',
      regex: true,
      replaceAll: true,
    });
    assert.equal(starts.value, `edited id=${id} rev=2 (2 replacements): lines (chars=28)`);
    assert.equal((await caller.call('notes.read', { id })).value, '[todo]: one\n[TODO]: two\ndone');

    // No DOTALL: `.` does not cross the newline, so a pattern that would need it finds nothing.
    const across = await caller.call('notes.edit', { id, old: 'one.done', new: 'x', regex: true });
    assert.equal(across.ok, false);
    assert.equal(
      across.error,
      `there is no such text in the document id=${id} (old was read as a regular expression)`,
    );
  });
});

test('notes edit refuses a pattern it cannot compile, and writes nothing', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'broken', text: 'anything' });
    const id = await idOf(caller, 'broken');

    // RE2 has no lookaround and no backreferences: what it cannot run is named out loud, with
    // RE2's own reason, instead of a backtracking engine being handed the pattern.
    const lookahead = await caller.call('notes.edit', {
      id,
      old: 'any(?=thing)',
      new: 'x',
      regex: true,
    });
    assert.equal(lookahead.ok, false);
    assert.match(lookahead.error ?? '', /^old is not a valid regular expression: /);

    const unbalanced = await caller.call('notes.edit', {
      id,
      old: '(unclosed',
      new: 'x',
      regex: true,
    });
    assert.equal(unbalanced.ok, false);
    assert.match(
      unbalanced.error ?? '',
      /^old is not a valid regular expression: .*missing closing/,
    );

    // Neither refusal wrote anything: the next edit still lands on revision 2, and the text is
    // what `add` left there.
    assert.equal((await caller.call('notes.read', { id })).value, 'anything');
    const after = await caller.call('notes.edit', { id, old: 'any', new: 'every' });
    assert.equal(after.value, `edited id=${id} rev=2 (1 replacement): broken (chars=10)`);
    assert.equal((await caller.call('notes.read', { id })).value, 'everything');
  });
});

test('notes uses the query exactly as it was sent, and edit/append honour expectedRevision', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'spaces', text: 'alpha beta' });
    const id = await idOf(caller, 'spaces');

    // The pattern is compiled as it arrived: trimming it would turn `"beta "` (beta and a space)
    // into `beta` and find a match that is not there.
    const trailing = (await caller.call('notes.search', { query: 'beta ', regex: true }))
      .value as Result;
    assert.equal(trailing.docs, 0);
    const bare = (await caller.call('notes.search', { query: 'beta', regex: true }))
      .value as Result;
    assert.equal(bare.docs, 1);
    // Same at the front: `^ alpha` is a line that starts with a space, which this one does not.
    const leading = (await caller.call('notes.search', { query: '^ alpha', regex: true }))
      .value as Result;
    assert.equal(leading.docs, 0);
    const anchored = (await caller.call('notes.search', { query: '^alpha', regex: true }))
      .value as Result;
    assert.equal(anchored.docs, 1);
    // A query of spaces is a pattern that matches spaces, not an empty query (which is "everything").
    const blank = (await caller.call('notes.search', { query: ' ', regex: true })).value as Result;
    assert.equal(blank.docs, 1);
    assert.equal(blank.hits[0].matchCount, 1);

    // `edit` and `append` take expectedRevision the way `rewrite` does: a stale one is a conflict,
    // nothing is written, and the answer names the revision it found.
    const staleEdit = await caller.call('notes.edit', {
      id,
      old: 'alpha',
      new: 'ALPHA',
      expectedRevision: 0,
    });
    assert.equal(staleEdit.ok, false);
    assert.match(staleEdit.error ?? '', /^conflict: memo id=/);
    const staleAppend = await caller.call('notes.append', {
      id,
      text: 'more',
      expectedRevision: 0,
    });
    assert.equal(staleAppend.ok, false);
    assert.match(staleAppend.error ?? '', /^conflict: memo id=/);
    assert.equal((await caller.call('notes.read', { id })).value, 'alpha beta');

    const goodEdit = await caller.call('notes.edit', {
      id,
      old: 'alpha',
      new: 'ALPHA',
      expectedRevision: 1,
    });
    assert.equal(goodEdit.ok, true);
    const goodAppend = await caller.call('notes.append', {
      id,
      text: 'more',
      expectedRevision: 2,
    });
    assert.equal(goodAppend.ok, true);
    assert.equal((await caller.call('notes.read', { id })).value, 'ALPHA beta\nmore');

    // The revision is checked the way `rewrite` checks it: a string or a negative is refused.
    const silly = await caller.call('notes.append', { id, text: 'x', expectedRevision: '2' });
    assert.equal(silly.ok, false);
    assert.match(silly.error ?? '', /^expectedRevision wants a whole number, zero or more/);
  });
});

test('notes appends one line at the end of a document', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'log', text: 'first' });
    const id = await idOf(caller, 'log');

    const appended = await caller.call('notes.append', { id, text: 'second' });
    assert.equal(appended.value, `appended to id=${id} rev=2 (+6 characters): log (chars=12)`);
    // The newline is added for the caller: an append never glues two entries into one line.
    assert.equal((await caller.call('notes.read', { id })).value, 'first\nsecond');
    await caller.call('notes.append', { id, text: 'third' });
    assert.equal((await caller.call('notes.read', { id })).value, 'first\nsecond\nthird');

    // An empty document gets the line with no leading blank line.
    await caller.call('notes.add', { title: 'blank' });
    const blank = await idOf(caller, 'blank');
    await caller.call('notes.append', { id: blank, text: 'only' });
    assert.equal((await caller.call('notes.read', { id: blank })).value, 'only');

    // An empty append is refused, but whitespace is text: `edit` and `append` never trim what the
    // caller sent, so a line made of spaces is a line.
    const nothing = await caller.call('notes.append', { id, text: '' });
    assert.equal(nothing.ok, false);
    assert.equal(
      nothing.error,
      'append wants the text to add -- call it as: notes.append ' +
        '{"id": number, "text": string, "expectedRevision"?: integer}',
    );
    assert.equal((await caller.call('notes.append', { id, text: '   ' })).ok, true);
  });
});

test('notes add and rewrite keep the text exactly as it arrived, newlines included', async () => {
  await withCaller(async (caller) => {
    // A body is text, not a label: nothing on the text path trims it. A trailing newline the
    // caller sent is still there when it is read back -- and still there for a later edit to name.
    await caller.call('notes.add', { title: 'tail', text: 'a\n' });
    const id = await idOf(caller, 'tail');
    assert.equal((await caller.call('notes.read', { id })).value, 'a\n');

    await caller.call('notes.rewrite', { id, text: '  padded\n' });
    assert.equal((await caller.call('notes.read', { id })).value, '  padded\n');

    // and an edit naming that newline matches
    const edited = await caller.call('notes.edit', { id, old: 'padded\n', new: 'padded' });
    assert.equal(edited.ok, true);
    assert.equal((await caller.call('notes.read', { id })).value, '  padded');
  });
});

test('notes lists summaries — no body — in characters, the one unit it measures in', async () => {
  await withCaller(async (caller) => {
    // Five characters and two lines: `chars` counts characters, not the thirteen bytes UTF-8 needs.
    await caller.call('notes.add', { title: '中文', text: '你好\n世界' });
    const id = await idOf(caller, '中文');

    const listed = await caller.call('notes.list', {});
    assert.equal(listed.ok, true);
    const summary = (listed.value as Summary[]).find((memo) => memo.id === id);
    assert.ok(summary);
    assert.deepEqual(Object.keys(summary).sort(), [
      'at',
      'chars',
      'id',
      'lines',
      'revision',
      'tag',
      'title',
    ]);
    assert.equal('text' in summary, false);
    // A summary says which revision the document is at: one write so far, the add.
    assert.equal(summary.revision, 1);
    assert.equal(summary.chars, 5);
    assert.equal(summary.lines, 2);
    assert.equal(summary.tag, '');
    assert.equal(typeof summary.at, 'string');

    // The number a summary reports is the number the bound is in: 10M characters fit, one more
    // does not.
    assert.equal(
      (await caller.call('notes.add', { title: 'fat', text: 'z'.repeat(10 * 1024 * 1024) })).ok,
      true,
    );
    const fat = (await caller.call('notes.list', {})).value as Summary[];
    assert.equal(fat.find((memo) => memo.title === 'fat')?.chars, 10 * 1024 * 1024);
    assert.equal(
      (await caller.call('notes.add', { title: 'fatter', text: 'z'.repeat(10 * 1024 * 1024 + 1) }))
        .ok,
      false,
    );

    // An empty body has no lines. (`add` keeps the body as it arrived, so a body is empty only
    // when it was sent empty -- the trim is nobody's business but the caller's.)
    await caller.call('notes.add', { title: 'empty' });
    await caller.call('notes.add', { title: 'two lines', text: 'one\ntwo' });
    const all = (await caller.call('notes.list', {})).value as Summary[];
    assert.equal(all.find((memo) => memo.title === 'empty')?.lines, 0);
    assert.equal(all.find((memo) => memo.title === 'two lines')?.lines, 2);
    assert.deepEqual(
      all.map((memo) => memo.title),
      ['two lines', 'empty', 'fat', '中文'],
    );

    // An unknown tag is an empty answer, not an error; no tag at all is still every document.
    assert.equal(((await caller.call('notes.list', { tag: 'nope' })).value as Summary[]).length, 0);
  });
});

test('notes searches for places, and a place can be read back', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', {
      title: 'places',
      text: 'first line\nThe Needle Is Here and needle again\nthird line',
    });
    const id = await idOf(caller, 'places');

    const found = (await caller.call('notes.search', { query: 'needle', regex: true }))
      .value as Result;
    assert.equal(found.docs, 1);
    assert.equal(found.hits.length, 1);
    assert.deepEqual(Object.keys(found).sort(), ['docs', 'hits']);
    const hit = found.hits[0];
    assert.equal(hit.id, id);
    assert.equal(hit.matchCount, 2);
    assert.equal(hit.matches.length, 2);
    assert.equal('text' in hit, false);
    assert.equal(hit.chars, 57);
    assert.equal(hit.lines, 3);

    // Case-insensitive search, the document's own text back — `match` keeps the capital N. The
    // place is a 0-based character offset from the start of the document, and nothing else: no
    // line, no column, no text around it.
    assert.equal(hit.matches[0].match, 'Needle');
    assert.equal(hit.matches[1].match, 'needle');
    assert.equal(hit.matches[0].offset, 'first line\nThe '.length);
    assert.equal(hit.matches[1].offset, 'first line\nThe Needle Is Here and '.length);
    assert.deepEqual(Object.keys(hit.matches[0]).sort(), ['match', 'offset']);

    // The offset cuts the document at the hit: `read` hands over the text, and the slice there is
    // the match.
    const full = (await caller.call('notes.read', { id })).value as string;
    for (const match of hit.matches) {
      assert.equal(full.slice(match.offset, match.offset + match.match.length), match.match);
    }

    // Title and tag are not searched; a miss is an empty answer, not an error.
    assert.equal(
      ((await caller.call('notes.search', { query: 'places' })).value as Result).docs,
      0,
    );
    await caller.call('notes.add', { title: 'tagged', text: 'nothing here', tag: 'query' });
    assert.equal(((await caller.call('notes.search', { query: 'query' })).value as Result).docs, 0);
  });
});

test('notes says how much it cut off: three places a document, every document', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'many', text: 'hit hit hit hit hit' });
    const id = await idOf(caller, 'many');

    const one = (await caller.call('notes.search', { query: 'hit' })).value as Result;
    assert.equal(one.hits[0].matchCount, 5);
    assert.equal(one.hits[0].matches.length, 3);
    assert.equal(one.hits[0].id, id);

    // Twenty-five documents with a hit: all twenty-five come back, newest first. There is no cap on
    // documents — the places are what is cut — and the answer says so with one number.
    for (let i = 0; i < 25; i += 1)
      await caller.call('notes.add', { title: `doc ${i}`, text: 'needle' });
    const many = (await caller.call('notes.search', { query: 'needle' })).value as Result;
    assert.equal(many.docs, 25);
    assert.equal(many.hits.length, 25);
    assert.deepEqual(
      many.hits.map((entry) => entry.title),
      Array.from({ length: 25 }, (_, index) => `doc ${24 - index}`),
    );

    // An empty query is not "everything" and not a search: listing documents is `list`'s job,
    // so an empty query is refused like a missing one.
    const empty = await caller.call('notes.search', { query: '' });
    assert.equal(empty.ok, false);
    assert.equal(
      empty.error,
      'search wants a query to look for (query cannot be empty) -- call it as: notes.search ' +
        '{"query": string, "regex"?: boolean, "tag"?: string, "id"?: integer}',
    );

    // A hit is a place, not a quotation: the offset counts from the start of the document, across
    // lines, and the match is the whole of what the pattern matched.
    await caller.call('notes.add', {
      title: 'long',
      text: `${'a'.repeat(60)} needle ${'b'.repeat(60)}\nafter`,
    });
    const long = (await caller.call('notes.search', { query: 'needle' })).value as Result;
    const place = long.hits[0].matches[0];
    assert.equal(place.offset, `${'a'.repeat(60)} `.length);
    assert.equal(place.match, 'needle');
  });
});

test('notes tags are labels: exact match, one per document, counted from the documents', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'in work', text: 'w', tag: 'work' });
    await caller.call('notes.add', { title: 'deeper label', text: 'd', tag: 'work/2026' });
    await caller.call('notes.add', { title: 'untagged', text: 'u' });
    await caller.call('notes.add', { title: 'doubled', text: 's', tag: '  work   spaces  ' });

    // A tag is a label, not a path: `work` finds `work`, not `work/2026`.
    assert.equal(((await caller.call('notes.list', { tag: 'work' })).value as Summary[]).length, 1);
    assert.equal(
      ((await caller.call('notes.list', { tag: 'work/2026' })).value as Summary[]).length,
      1,
    );
    assert.equal(((await caller.call('notes.list', { tag: 'wor' })).value as Summary[]).length, 0);
    // Trimmed outside, inner runs of whitespace collapsed: one label, however it was typed.
    assert.equal(
      ((await caller.call('notes.list', { tag: 'work spaces' })).value as Summary[]).length,
      1,
    );
    assert.equal(
      ((await caller.call('notes.list', { tag: 'work  spaces' })).value as Summary[]).length,
      1,
    );
    const doubled = await idOf(caller, 'doubled');
    assert.equal((await caller.call('notes.get', { id: doubled })).value.tag, 'work spaces');

    // One tag per document, counted from the documents — nothing is stored for a tag, and the
    // store starts with no documents at all.
    assert.deepEqual((await caller.call('notes.tags', {})).value, [
      { tag: '', count: 1 },
      { tag: 'work', count: 1 },
      { tag: 'work spaces', count: 1 },
      { tag: 'work/2026', count: 1 },
    ]);

    // Refiling is a partial update, and `..` is an ordinary character in a label.
    assert.equal(
      (await caller.call('notes.rewrite', { id: doubled, tag: '..' })).value,
      `rewrote id=${doubled} rev=2: doubled (chars=1)`,
    );
    assert.equal(((await caller.call('notes.list', { tag: '..' })).value as Summary[]).length, 1);
    assert.equal(
      ((await caller.call('notes.list', { tag: 'work spaces' })).value as Summary[]).length,
      0,
    );

    const tooLong = await caller.call('notes.rewrite', { id: doubled, tag: 'x'.repeat(65) });
    assert.equal(tooLong.ok, false);
    assert.equal(
      tooLong.error,
      'tag cannot be longer than 64 characters -- call it as: notes.rewrite ' +
        '{"id": number, "title"?: string, "text"?: string, "tag"?: string, "expectedRevision"?: integer}',
    );

    // A search scopes by tag the way list does — exactly.
    assert.equal(
      ((await caller.call('notes.search', { query: 'd', tag: 'work/2026' })).value as Result).docs,
      1,
    );
    assert.equal(
      ((await caller.call('notes.search', { query: 'd', tag: 'work' })).value as Result).docs,
      0,
    );

    // Deleting the last document of a tag is how that tag goes away.
    await caller.call('notes.delete', { id: await idOf(caller, 'in work') });
    assert.deepEqual((await caller.call('notes.tags', {})).value, [
      { tag: '', count: 1 },
      { tag: '..', count: 1 },
      { tag: 'work/2026', count: 1 },
    ]);
    assert.equal(((await caller.call('notes.list', { tag: 'work' })).value as Summary[]).length, 0);
  });
});

test('notes refuses a document over its size bound and leaves the old text alone', async () => {
  await withCaller(async (caller) => {
    const tooBig = await caller.call('notes.add', {
      title: 'big',
      text: 'x'.repeat(10 * 1024 * 1024 + 1),
    });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.error, 'the document is 10485761 characters, over the 10485760 limit');

    const near = 'x'.repeat(10 * 1024 * 1024 - 5);
    assert.equal((await caller.call('notes.add', { title: 'grow', text: near })).ok, true);
    const id = await idOf(caller, 'grow');

    const grown = await caller.call('notes.append', { id, text: 'y'.repeat(10) });
    assert.equal(grown.ok, false);
    assert.match(String(grown.error), /over the 10485760 limit/);
    // The refused write left the document as it was: the bound is checked before anything is saved.
    assert.equal((await caller.call('notes.read', { id })).value.length, near.length);
  });
});

test('notes keeps a document, its tag and its edits across a restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'node-agent-notes-tags-'));
  const database = join(directory, 'history.sqlite');
  try {
    await withNotes(database, async (caller, history) => {
      await caller.call('notes.add', { title: 'kept', text: 'one\ntwo', tag: 'work' });
      const id = await idOf(caller, 'kept');
      await caller.call('notes.edit', { id, old: 'two', new: 'TWO' });

      // One unit carries the whole document, tag included; the small index carries only ids and
      // the allocator, which is what makes a refiling one save instead of a rewrite of the store.
      const unit = history.store.load('default', 'notes', `memos.${id}`)?.meta as Memo;
      assert.equal(unit.title, 'kept');
      assert.equal(unit.text, 'one\nTWO');
      assert.equal(unit.tag, 'work');
      assert.equal(typeof unit.at, 'string');
      assert.deepEqual(history.store.load('default', 'notes', 'memos')?.meta, {
        ids: [id],
        nextId: id + 1,
      });
    });

    await withNotes(database, async (caller) => {
      const id = await idOf(caller, 'kept');
      assert.equal((await caller.call('notes.read', { id })).value, 'one\nTWO');
      assert.equal((await caller.call('notes.get', { id })).value.tag, 'work');
      assert.deepEqual((await caller.call('notes.tags', {})).value, [{ tag: 'work', count: 1 }]);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('notes declares one schema per capability, and the page carries the tag filter', async () => {
  const notes = new NotesNode(testContext());

  // The capability list is declared once in the source; the schemas the model reads are the package
  // node block, so this pins the two together instead of letting them drift apart.
  const manifest = nodeManifestOfPackage(fileURLToPath(new URL('..', import.meta.url)));
  assert.deepEqual(Object.keys(notes.handlers), [...NAMES, 'ui']);
  for (const name of [...NAMES, 'ui'])
    assert.ok(
      (manifest.caps[name] as { description?: string } | undefined)?.description,
      `${name} has no description`,
    );

  assert.match(String(await notes.handlers.ui!({})), /tagFilter/);
});

test('the library column is the scroller, and the head is not wrapped around it', () => {
  const html = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');

  // The panel is a flex column: the head is `flex: none`, and the list is the child that takes what
  // is left and scrolls. A wrapper edit once swallowed the head's closing tag, which made the list
  // its child: the list then grew to its content (7756px with 68 memos) and the panel — which is
  // `overflow: hidden` — clipped every card below the fold. Only a browser saw it, so the shape is
  // pinned: the head closes before the list starts.
  assert.match(html, /\.list\s*\{[^}]*flex:\s*1[^}]*min-height:\s*0/s);
  assert.match(html, /\.list\s*\{[^}]*overflow-y:\s*auto/s);
  const head = html.slice(
    html.indexOf('<div class="library-head">'),
    html.indexOf('<div class="list"'),
  );
  assert.ok(head.length > 0, 'the library head and the list are both in the page');
  assert.equal(
    (head.match(/<div\b/g) ?? []).length,
    (head.match(/<\/div>/g) ?? []).length,
    'the head has to close before the list: one unclosed div makes the list its child',
  );
});

// `index.ts` reads `./ui.html` next to its own file, so a running node serves dist/ui.html while this
// suite reads src/: a build that has not been re-run hands the browser the old page.
test('the served copy is the page in src', (t) => {
  const built = new URL('../dist/ui.html', import.meta.url);
  if (!existsSync(built)) return t.skip('dist/ is only there after `npm run build`');
  assert.equal(
    readFileSync(built, 'utf8'),
    readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8'),
    'run `npm run build`: the page in dist/ is copied from src/, not compiled',
  );
});

// The query a search takes is an RE2 regular expression: `hits` runs it with `re2js`, so a pattern
// is a pattern (`a.b` is any character), and one RE2 cannot compile is refused with RE2's reason
// rather than searched as text. Being linear-time is the point of RE2 here: `(a+)+$` against 200 000
// characters of `a` is one pass, not a hang.
test('search matches its query as an RE2 regular expression', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', {
      title: 'regexish',
      text: 'literal (a+)+$ here\nand a.b there',
    });
    await caller.call('notes.add', { title: 'dots', text: 'axb' });

    // `.` is any character: `a.b` finds the document that spells it out and the one holding `axb`.
    const dot = (await caller.call('notes.search', { query: 'a.b', regex: true })).value as Result;
    assert.deepEqual(dot.hits.map((hit) => hit.title).sort(), ['dots', 'regexish']);

    // A character class and an alternation are patterns, and `match` is the document's own text,
    // not the pattern that found it.
    const cls = (await caller.call('notes.search', { query: 'a[x.]b', regex: true }))
      .value as Result;
    assert.deepEqual(cls.hits.map((hit) => hit.title).sort(), ['dots', 'regexish']);
    const alt = (await caller.call('notes.search', { query: 'literal|axb', regex: true }))
      .value as Result;
    assert.deepEqual(alt.hits.map((hit) => hit.title).sort(), ['dots', 'regexish']);
    const hit = alt.hits.find((entry) => entry.title === 'regexish')!;
    assert.equal(hit.matches[0].match, 'literal');

    // The search is case-insensitive, and `^`/`$` sit at line boundaries.
    await caller.call('notes.add', {
      title: 'lines',
      text: 'first line\nThe Needle Is Here\nthird line',
    });
    const anchored = (await caller.call('notes.search', { query: '^the needle', regex: true }))
      .value as Result;
    assert.deepEqual(
      anchored.hits.map((entry) => entry.title),
      ['lines'],
    );
    assert.equal(anchored.hits[0].matches[0].offset, 'first line\n'.length);
    const tail = (await caller.call('notes.search', { query: 'line$', regex: true }))
      .value as Result;
    assert.equal(tail.hits[0].matchCount, 2);

    // A pattern that can match nothing is not a hit at every position: only a match that consumed
    // text is a place.
    const empty = (await caller.call('notes.search', { query: 'a*', regex: true })).value as Result;
    for (const entry of empty.hits) assert.ok(entry.matches.every((m) => m.match.length > 0));
    const star = (await caller.call('notes.search', { query: 'q*', regex: true })).value as Result;
    assert.equal(star.docs, 0);

    // Case-insensitivity is a flag the pattern can turn off inline, the way RE2 allows.
    const sensitive = (await caller.call('notes.search', { query: '(?-i)Needle', regex: true }))
      .value as Result;
    assert.deepEqual(
      sensitive.hits.map((entry) => entry.title),
      ['lines'],
    );

    // A pattern RE2 cannot compile is refused with what RE2 said, not run as text: a lone bracket
    // is an unbalanced group, and a lookaround is a construct RE2 does not support.
    const unbalanced = await caller.call('notes.search', { query: '(', regex: true });
    assert.equal(unbalanced.ok, false);
    assert.match(
      unbalanced.error ?? '',
      /query is not a valid regular expression: .*missing closing/,
    );
    const lookahead = await caller.call('notes.search', { query: '(?=x)', regex: true });
    assert.equal(lookahead.ok, false);
    assert.match(lookahead.error ?? '', /query is not a valid regular expression: /);

    // Punctuation that has no regex meaning is still itself: `C++` is a repetition error, `C\+\+`
    // is the text, and `RE2JS.quote` is how a caller writes a literal.
    await caller.call('notes.add', { title: 'pluses', text: 'C++ and (a+)+$' });
    const quoted = (await caller.call('notes.search', { query: 'C\\+\\+', regex: true }))
      .value as Result;
    assert.deepEqual(
      quoted.hits.map((entry) => entry.title),
      ['pluses'],
    );
    const bad = await caller.call('notes.search', { query: 'C++', regex: true });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? '', /query is not a valid regular expression: .*nested repetition/);

    // A query shaped like a catastrophic pattern is one linear pass over 200 000 characters: no
    // backtracking, so a pattern that would spin a JS RegExp answers (or finds nothing) at once.
    await caller.call('notes.add', { title: 'long run', text: 'a'.repeat(200_000) });
    const started = process.hrtime.bigint();
    const none = (await caller.call('notes.search', { query: '((a+)+)+b', regex: true }))
      .value as Result;
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(none.docs, 0);
    assert.ok(ms < 2000, `search took ${ms}ms over 200 000 characters`);
    const whole = (await caller.call('notes.search', { query: '((a+)+)+$', regex: true }))
      .value as Result;
    assert.equal(whole.docs, 1);
    assert.equal(whole.hits[0].title, 'long run');
  });
});

test('calls that arrive at once do not lose each other', async () => {
  await withCaller(async (caller) => {
    // Three adds at the same moment: three documents, three ids — the index's own revision is
    // what hands out the next id, so no two of them can take the same one.
    const added = await Promise.all([
      caller.call('notes.add', { title: 'one', text: 'a' }),
      caller.call('notes.add', { title: 'two', text: 'b' }),
      caller.call('notes.add', { title: 'three', text: 'c' }),
    ]);
    for (const answer of added) assert.equal(answer.ok, true, String(answer.error));

    const listed = (await caller.call('notes.list', {})).value as Summary[];
    assert.deepEqual(listed.map((memo) => memo.title).sort(), ['one', 'three', 'two']);
    assert.equal(new Set(listed.map((memo) => memo.id)).size, 3);

    // Two appends to one document at once both land: the one that wrote second read the text the
    // first one wrote, and added its line after it.
    const id = listed.find((memo) => memo.title === 'one')!.id;
    const appended = await Promise.all([
      caller.call('notes.append', { id, text: 'first line' }),
      caller.call('notes.append', { id, text: 'second line' }),
    ]);
    for (const answer of appended) assert.equal(answer.ok, true, String(answer.error));
    const text = (await caller.call('notes.read', { id })).value as string;
    assert.deepEqual(text.split('\n').sort(), ['a', 'first line', 'second line']);

    // A delete and an add at once: the new document is in the list and the deleted one is not,
    // and nothing left behind points at a document whose unit is gone.
    const doomed = listed.find((memo) => memo.title === 'two')!.id;
    const [deleted, born] = await Promise.all([
      caller.call('notes.delete', { id: doomed }),
      caller.call('notes.add', { title: 'four', text: 'd' }),
    ]);
    assert.equal(deleted.ok, true, String(deleted.error));
    assert.equal(born.ok, true, String(born.error));
    const after = (await caller.call('notes.list', {})).value as Summary[];
    assert.deepEqual(after.map((memo) => memo.title).sort(), ['four', 'one', 'three']);
    assert.equal((await caller.call('notes.get', { id: doomed })).ok, false);
    assert.equal((await caller.call('notes.read', { id })).ok, true);
  });
});

test('two writes that name the same revision: one lands, the other is told it is stale', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'raced', text: 'start' });
    const id = await idOf(caller, 'raced');

    // Both read revision 1 and both write against it. The history node lets exactly one through;
    // the other is the conflict, not a silent overwrite of the write that landed first.
    const answers = await Promise.all([
      caller.call('notes.rewrite', { id, text: 'from A', expectedRevision: 1 }),
      caller.call('notes.rewrite', { id, text: 'from B', expectedRevision: 1 }),
    ]);
    const landed = answers.filter((answer) => answer.ok);
    const refused = answers.filter((answer) => !answer.ok);
    assert.equal(landed.length, 1);
    assert.equal(refused.length, 1);
    assert.match(String(refused[0]!.error), /^conflict: memo id=/);

    const stored = (await caller.call('notes.read', { id })).value as string;
    assert.ok(stored === 'from A' || stored === 'from B');
    assert.equal((await caller.call('notes.get', { id })).value.revision, 2);
  });
});

test('notes.get hands out the entry, the first ten characters of the body and its length', async () => {
  await withCaller(async (caller) => {
    // A body longer than ten characters: the entry shows the first ten and an ellipsis, and
    // `chars` says how long the body really is — the rest is one `read` away.
    const body = 'one two three four five';
    await caller.call('notes.add', { title: 'preview', text: body });
    const id = await idOf(caller, 'preview');

    const entry = (await caller.call('notes.get', { id })).value as GetResult;
    assert.equal(entry.text, 'one two th…');
    assert.equal(entry.chars, body.length);
    assert.equal(entry.revision, 1);
    // The whole body is `read`'s to hand out, and it still does.
    assert.equal((await caller.call('notes.read', { id })).value, body);

    // Ten characters or fewer is the whole preview: no ellipsis, nothing cut.
    await caller.call('notes.add', { title: 'short', text: 'a b c' });
    const short = (await caller.call('notes.get', { id: await idOf(caller, 'short') }))
      .value as GetResult;
    assert.equal(short.text, 'a b c');
    assert.equal(short.chars, 5);

    // A Chinese body is cut by the same count of characters, not by words.
    const han = '今天天气很好，我们去公园散步。';
    await caller.call('notes.add', { title: 'han', text: han });
    const chinese = (await caller.call('notes.get', { id: await idOf(caller, 'han') }))
      .value as GetResult;
    assert.equal(chinese.text, '今天天气很好，我们去…');
    assert.equal(chinese.chars, han.length);
  });
});

test('search reads the query as literal text unless regex:true, and names the other reading', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'dots', text: 'and a.b there\nNeedle and needle' });
    await caller.call('notes.add', { title: 'sums', text: 'x a+b y' });

    // `a.b` is the three characters, not a shape: only the document that spells it out is a hit.
    const literal = (await caller.call('notes.search', { query: 'a.b' })).value as Result;
    assert.deepEqual(
      literal.hits.map((h) => h.title),
      ['dots'],
    );
    assert.equal(literal.hits[0].matches[0].match, 'a.b');

    // Case is exact without regex:true: only the lowercase `needle` is a place.
    const lower = (await caller.call('notes.search', { query: 'needle' })).value as Result;
    assert.equal(lower.hits[0].matchCount, 1);
    assert.equal(lower.hits[0].matches[0].match, 'needle');

    // Nothing matched the way the call asked for: the other reading is a warning, not a search
    // -- `docs` stays 0 and `hits` stays empty.
    const asPattern = (await caller.call('notes.search', { query: 'Needle|needle' }))
      .value as Result;
    assert.equal(asPattern.docs, 0);
    assert.deepEqual(asPattern.hits, []);
    assert.match(
      asPattern.warning ?? '',
      /^no literal match; as a regular expression it would match 1 document\(s\)/,
    );

    // And the other way round: as a pattern `a+b` is a repetition and finds nothing, while the
    // text holds `a+b` as it stands.
    const asLiteral = (await caller.call('notes.search', { query: 'a+b', regex: true }))
      .value as Result;
    assert.equal(asLiteral.docs, 0);
    assert.match(
      asLiteral.warning ?? '',
      /^no regular-expression match; as literal text it appears in 1 document/,
    );

    // With regex:true the shape is back: `a.b` finds both spellings, and case folds.
    const pattern = (await caller.call('notes.search', { query: 'a.b', regex: true }))
      .value as Result;
    assert.deepEqual(pattern.hits.map((h) => h.title).sort(), ['dots', 'sums']);
    const fold = (await caller.call('notes.search', { query: 'needle', regex: true }))
      .value as Result;
    assert.equal(fold.hits[0].matchCount, 2);

    // `regex` is a boolean when it is sent.
    const bad = await caller.call('notes.search', { query: 'x', regex: 'yes' });
    assert.equal(bad.ok, false);
    assert.equal(
      bad.error,
      'regex wants true or false -- call it as: notes.search {"query": string, "regex"?: boolean, "tag"?: string, "id"?: integer}',
    );
  });
});

test('edit names the other reading of old in its complaint, and writes nothing for it', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'notes', text: 'call f(x) and g(x)' });
    const id = await idOf(caller, 'notes');

    // Literal `old` that is not in the text but would be a pattern: the refusal says so.
    const asPattern = await caller.call('notes.edit', { id, old: 'f\\(x\\)', new: 'f(y)' });
    assert.equal(asPattern.ok, false);
    assert.equal(
      asPattern.error,
      `there is no such text in the document id=${id} (old was read literally; as a regular expression it would match -- pass regex:true)`,
    );

    // regex:true with a pattern that matches nothing but is in the text literally: same.
    const asLiteral = await caller.call('notes.edit', {
      id,
      old: 'f(x)',
      new: 'f(y)',
      regex: true,
    });
    assert.equal(asLiteral.ok, false);
    assert.match(
      asLiteral.error ?? '',
      /\(old was read as a regular expression; as literal text it appears at offset 5 -- drop regex:true\)/,
    );

    // Neither hint was work done: the document is what `add` left there.
    assert.equal((await caller.call('notes.read', { id })).value, 'call f(x) and g(x)');

    // `new` is literal text: a `$` is written as it stands, not read as a group.
    const literal = await caller.call('notes.edit', { id, old: 'f(x)', new: 'f($1 $& $$)' });
    assert.equal(literal.ok, true);
    assert.equal((await caller.call('notes.read', { id })).value, 'call f($1 $& $$) and g(x)');

    // `delete` takes expectedRevision the way the other writes do.
    const stale = await caller.call('notes.delete', { id, expectedRevision: 0 });
    assert.equal(stale.ok, false);
    assert.match(stale.error ?? '', /^conflict: memo id=/);
    const gone = await caller.call('notes.delete', { id, expectedRevision: 2 });
    assert.equal(gone.ok, true);
  });
});

test('search can be narrowed to one document with id, and an id no memo has is refused', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', { title: 'first', text: 'alpha needle here', tag: 'work' });
    await caller.call('notes.add', { title: 'second', text: 'another needle there', tag: 'home' });
    const first = await idOf(caller, 'first');
    const second = await idOf(caller, 'second');

    // Without id the query looks in every document, as before.
    const both = (await caller.call('notes.search', { query: 'needle' })).value as Result;
    assert.deepEqual(both.hits.map((hit) => hit.title).sort(), ['first', 'second']);

    // With id only that document is searched -- the one the caller meant, by number.
    const one = (await caller.call('notes.search', { query: 'needle', id: second })).value as Result;
    assert.equal(one.docs, 1);
    assert.deepEqual(one.hits.map((hit) => hit.title), ['second']);

    // id and tag both apply: the document is that one and has to carry that tag.
    const mismatch = (await caller.call('notes.search', { query: 'needle', id: second, tag: 'work' }))
      .value as Result;
    assert.equal(mismatch.docs, 0);

    // regex:true reads the query as a pattern inside that one document too.
    const pattern = (await caller.call('notes.search', { query: 'n.edle', regex: true, id: first }))
      .value as Result;
    assert.equal(pattern.docs, 1);
    assert.equal(pattern.hits[0].title, 'first');

    // An id no memo carries is refused the way read refuses it, not answered with an empty result.
    const missing = await caller.call('notes.search', { query: 'needle', id: 99 });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? '', /no memo with id=99/);

    // id must be a whole number when it is sent.
    const wrong = await caller.call('notes.search', { query: 'needle', id: '2' });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error ?? '', /id wants an integer -- call it as: notes\.search/);
  });
});

test('a search with more places than it lists says how many were left out', async () => {
  await withCaller(async (caller) => {
    await caller.call('notes.add', {
      title: 'many',
      text: 'needle a needle b needle c needle d',
    });

    const found = (await caller.call('notes.search', { query: 'needle' })).value as Result;
    const hit = found.hits[0];
    assert.equal(hit.matchCount, 4);
    assert.equal(hit.matches.length, 3);
    // The places that are not listed are counted, so three matches are never read as all of them.
    assert.equal(hit.more, 1);

    // Three or fewer places: no `more` at all -- the list is the whole answer.
    const few = (await caller.call('notes.search', { query: 'needle b' })).value as Result;
    assert.equal(few.hits[0].matchCount, 1);
    assert.equal('more' in few.hits[0], false);

    // A pattern is cut the same way.
    const pattern = (await caller.call('notes.search', { query: 'needle .', regex: true }))
      .value as Result;
    assert.equal(pattern.hits[0].matchCount, 4);
    assert.equal(pattern.hits[0].matches.length, 3);
    assert.equal(pattern.hits[0].more, 1);
  });
});
