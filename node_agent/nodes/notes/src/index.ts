// notes: a document store living on the bus. Every memo is one document, and the capabilities are
// the operations a shell gives a text file: read it in chunks, replace a snippet inside it, append a
// line, search it for a place, keep it under a tag. Every document lives in the history node, and
// every call reads the units it needs and writes back what it changed — nothing is kept in this
// process between calls, so a restart, a second process and two calls at once all see the same store.
//
// Eleven capabilities, all about those documents:
//
//   read {id, offset?, limit?}      the document's text from a character offset (0-based), at most
//                                   `limit` characters, with a marker saying where it stopped
//   list {tag?}                     one summary per document (no body), newest first
//   get {id}                        one document's entry: metadata, the first 10 characters of the
//                                   body and the body's length in characters (`chars`)
//   search {query, tag?}            where a regular expression appears: character offset and the text
//   tags                            every tag in use, with how many documents carry it
//   add {title, text?, tag?}        a new document
//   rewrite {id, title?, text?, tag?, expectedRevision?}
//                                   rewrite the fields that were sent
//   edit {id, old, new?, replaceAll?, expectedRevision?}
//                                   regex replacement inside the text: `old` is an RE2 pattern,
//                                   `new` is what it matches replaced with (`$1` is a group)
//   append {id, text, expectedRevision?}
//                                   add a line at the end of the text
//   delete {id}                     throw the document away
//
// list and search hand back **summaries and places, never bodies**; `get` hands back the entry
// with the first 10 characters of the body and its length in characters; the whole body is what `read`
// chunks. That is deliberate — a summary costs a few dozen characters, so a model can look at the
// whole store, then at the one document it wants, and only then spend its context on the text: a
// search answer says *where* each hit is (its character offset, and the text it matched) instead
// of shipping the text again, and `get` says how long the text is without being the text.
//
// Nothing outside knows how it is stored, and the node does not know who is asking — the model may
// be writing your shopping list through run_on_node, the notes page may be doing it through /call.
//
// Every write also publishes the new list of summaries on the topic "notes" (its own id). The
// capabilities answer whoever called; the event reaches whoever is listening, which is how the page learns about a
// write it did not make itself. Both paths run through the same methods below, so there is no way
// to change the list without the page hearing about it — model, curl and page all end up here.
// The topic is the node's name, so a listener that still subscribes to the old `memory` topic has
// to follow the rename: the bus keys an event by (publishing node, topic), and there is no way to
// publish under a name this node no longer has without registering a second node at `memory`.
//
// Every document also carries a **revision**: the count of writes to it, which is its history unit's
// own revision. `get` and every summary say which revision the document is at, a write answers with
// the revision it left behind, and `rewrite`, `edit` and `append` can be told which revision they
// expect — `expectedRevision`. A document that is not at that revision is a **conflict**, answered as an
// error rather than written: two writers (a page left open in two tabs, a model and a page) then
// find out about each other instead of the second silently eating the first one's words. Writes
// without `expectedRevision` stay unconditional, which is what a model doing what it was told wants.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
// RE2 semantics in plain JavaScript: every compile and match below is linear in the input, so a
// pattern a model or a user pasted (`(a+)+$`) cannot spin the node on a long line the way `RegExp`
// would.
import { RE2JS } from 're2js';
import {
  Node,
  loadResource,
  paintPage,
  type NodeContext,
  type NodeHandlers,
  type Resource,
  type ToolArgs,
} from '@node-agent/sdk';

/** One document. `id` is its address and is assigned once and never reused; `tag` is the label it
 *  is filed under ('' means no tag, and nothing else — a tag is a label, not a folder); `text` is the
 *  contents, the one field `read`, `edit` and `append` work on; `at` is when it was last written. */
export type Memo = { id: number; title: string; text: string; tag: string; at: string };

/** A document without its body: what `list` and `search` hand back. `chars` is the body's length
 *  in characters — the same unit `read` counts offsets and `limit` in, and the one the size bound
 *  is in — and `lines` how many lines the document has.
 *  `revision` is how many times the document has been written: a page keeps it beside the copy it
 *  is showing, and the event announcing every write carries it too, so "has this document moved
 *  on since I read it" is a number the reader can compare instead of a guess. */
export type Summary = {
  id: number;
  title: string;
  tag: string;
  chars: number;
  lines: number;
  at: string;
  revision: number;
};

/** One document as `get` hands it out: the entry itself and the revision it is at. A writer that
 *  sends that revision back as `expectedRevision` is saying "only if nothing moved since I read
 *  it" — which is the difference between a conflict being reported and a change being overwritten. */
export type Entry = Memo & { revision: number };

/** One document as `get` hands it out: the entry, its body cut to the first 10 characters — the whole
 *  body is what `read` chunks — and `chars`, the body's length in characters, so a caller sees how
 *  much text there is before it asks for any of it. */
export type GetResult = Entry & { chars: number };

/** One place a query appears: 0-based character `offset` from the start of the document — the same
 *  unit `slice(offset, offset + match.length)` takes, so a caller can cut the text at the hit — and
 *  `match`, the text the pattern matched, in the document's own case. */
export type Match = { offset: number; match: string };

/** One document a query appears in: its summary, how many matches it holds, and the first few. */
export type Hit = Summary & {
  matchCount: number;
  matches: Match[];
  /** How many places `matches` left out -- there when there are more than MATCHES_PER_DOC of them,
   *  so a model that sees three matches knows whether those are all of them. */
  more?: number;
};

/** The answer to `search`: `docs` (the number of documents that matched) and one entry per one of
 *  them, newest first. There is no cap on documents — the store is small enough that a cap would
 *  only hide which documents hold the answer — so `docs` is always `hits.length`. `warning` is
 *  there only when the other reading of the query would have found something: a hint to read,
 *  never a search that was run -- nothing was matched for the caller. */
export type Result = { docs: number; hits: Hit[]; warning?: string };

/** One tag in use, and how many documents carry it. */
export type TagCount = { tag: string; count: number };

/** Characters of one document this node will hold. Documents are written by a model, so the bound
 *  is checked on the way in: that is what makes `read` safe on the way out, without it a made-up
 *  "limit" would be the only thing between the model and an arbitrarily large body of its own
 *  text. Ten million characters is room for a long log or a whole book; `read` is chunked, so a
 *  document this size still arrives a bounded piece at a time. */
const MAX_DOC_CHARS = 10 * 1024 * 1024;

/** How much of a search answer there is: at most this many places per document, of which the
 *  total is `matchCount`. Every document that matched comes back — the store is small enough that a
 *  cap would only hide which documents hold the answer — so the places are what is cut. */
const MATCHES_PER_DOC = 3;

/** The capability names in declaration order — the order the directory prints them in. `caps`, the
 *  error a mistyped capability gets, and the test that pins `caps` against `schemas` all read this
 *  one list, so the two can never drift apart. */
export const NAMES = [
  'list',
  'get',
  'read',
  'search',
  'tags',
  'add',
  'rewrite',
  'edit',
  'append',
  'delete',
];

/** The index unit: which documents exist, and the id the next `add` will take. A document's title,
 *  body and tag live in its own unit, which is what makes a rewrite one save. */
type NotesIndex = { ids: number[]; nextId: number };
/** What a store written before documents had a unit each holds: every body in one snapshot. */
type LegacyNotesState = { memos: Memo[]; nextId: number };
type HistoryUnit = { revision: number; meta: unknown };
type LoadedHistory = { unit: HistoryUnit | null };
type SavedHistory = { unit: HistoryUnit };
const HISTORY_UNIT = 'memos';
const memoUnit = (id: number): string => `${HISTORY_UNIT}.${id}`;

/** This package's node id. There is no per-node id from the bus any more -- the host names the
 *  endpoint -- so the page is filled in and the change event published under this constant. */
const NODE_ID = 'notes';

/** The page's capability name: `ui`, the row the old `PANEL` constant named. */
const PANEL = 'ui';

/** The page's Markdown renderer, carried inside the page the node hands out: markdown-it's browser
 *  build is text, and embedding it is what lets a note be drawn as Markdown with no network, no CDN
 *  and no second route. The page keeps raw HTML disabled, so a note stays the text the reader typed
 *  rather than markup the page would execute. */
const MARKDOWN_IT = readFileSync(
  createRequire(import.meta.url).resolve('markdown-it/dist/markdown-it.min.js'),
  'utf8',
);

/** The node's own page: the memo list and its editor, drawn for the browser. Content, not code. */
const PAGE = readFileSync(new URL('./ui.html', import.meta.url), 'utf8').replace(
  '/*__MARKDOWN_IT__*/',
  () => MARKDOWN_IT,
);

/** The page's words, in both languages: `src/i18n/*.json`, copied beside the compiled code by
 *  `npm run build` (scripts/copy-assets.mjs), which is the folder `node.i18n` names. */
const RESOURCE: Resource = loadResource(new URL('./i18n/', import.meta.url));

/** The tab's glyph is `src/icon.svg` now: the manifest points at the file and copy-assets puts it
 *  beside the build, so the icon travels as an asset instead of a string read into the source. */

/** How many times a write that lost a race reads again before it gives up. The store is a handful
 *  of units written by one person at a time; a retry that has not landed in five tries is a store
 *  that is busy or broken, and saying so beats looping. */
const MAX_ATTEMPTS = 5;

/** The arguments of every capability in one place: the concrete type each one is called with, the
 *  check that turns the wire's JSON into it, and the whole shape printed when a call does not fit.
 *  `NotesNode.handle` reads a call through `Args.<cap>(args)` at the dispatch, so every method
 *  below takes a checked value and parses nothing itself. */
export class Args {
  /** The argument schemas the package manifest declares — the ones the model is handed — read once,
   *  so a malformed call can be answered with the whole shape of the call it should have been. */
  private static readonly CAPS = (
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      node: {
        caps: Record<
          string,
          { properties?: Record<string, { type?: string }>; required?: string[] }
        >;
      };
    }
  ).node.caps;

  /** The whole shape of one call: `notes.read {"id": number, "offset"?: integer, "limit"?: integer}`. */
  static shape(cap: string): string {
    const schema = Args.CAPS[cap] ?? {};
    const required = new Set(schema.required ?? []);
    const type = (property: { type?: string }): string =>
      typeof property.type === 'string' ? property.type : 'any';
    const fields = Object.entries(schema.properties ?? {}).map(
      ([name, property]) => `"${name}"${required.has(name) ? '' : '?'}: ${type(property)}`,
    );

    return `notes.${cap} {${fields.join(', ')}}`;
  }

  /** A malformed call is refused with the whole shape of the call in the message: a model that sent
   *  the wrong arguments is shown what the call looks like, not only which field it got wrong. */
  private static wrong(cap: string, why: string): never {
    throw new Error(`${why} -- call it as: ${Args.shape(cap)}`);
  }

  /** The wire carries JSON, not TypeScript: every argument is checked before it is used. */
  private static string(cap: string, value: unknown, what: string, required = true): string {
    if (value === undefined && !required) return '';
    if (typeof value !== 'string') Args.wrong(cap, `${what} wants a string`);

    return value.trim();
  }

  /** `id` has to be a whole number — a model that sends "3" gets told, instead of a wrong memo. */
  private static integer(cap: string, value: unknown, what: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value))
      Args.wrong(cap, `${what} wants an integer`);

    return value;
  }

  /** `expectedRevision` on every write that can carry one: a whole number, zero or more, and nothing
   *  else — a revision the wire made up is refused rather than silently ignored. */
  private static expected(cap: string, value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
      Args.wrong(cap, 'expectedRevision wants a whole number, zero or more');

    return value;
  }

  /** `id` on `search`: a whole number naming the one document to search inside, or absent for all
   *  of them. Anything else is refused rather than searched for nothing. */
  private static optionalId(cap: string, value: unknown): number | undefined {
    if (value === undefined) return undefined;

    return Args.integer(cap, value, 'id');
  }

  /** An optional whole number: `offset`/`limit` in characters, where anything else means "not given"
   *  rather than a bad argument — a read with a nonsense limit should still read the document. */
  private static count(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
  }

  /** `regex` on `edit` and `search`: true reads the string as an RE2 pattern, false (or absent)
   *  takes it as literal text. Anything that is not a boolean is refused rather than guessed. */
  private static flag(cap: string, value: unknown, what: string): boolean {
    if (value === undefined) return false;
    if (typeof value !== 'boolean') Args.wrong(cap, `${what} wants true or false`);

    return value;
  }

  /** A string used exactly as it arrived. Every body and every pattern is text: a body or a
   *  snippet that begins or ends with a space or a newline is still that text — replacing three
   *  lines with four has to keep the newline it was handed, and a body stored with a trailing
   *  newline has to come back with it, so a later `edit` naming that newline still matches. That
   *  is why nothing on the text path trims: not `old`, not `new`, not `text`. Only labels
   *  (titles, tags) go through `string`, which trims. */
  private static raw(cap: string, value: unknown, what: string): string {
    if (typeof value !== 'string') Args.wrong(cap, `${what} wants a string`);

    return value;
  }

  /** A tag: a label, not a path. `''` means no tag, outer whitespace goes, and runs of whitespace
   *  inside a tag collapse to one space — a tag is shown on one line of a dropdown. `/` and `..` are
   *  ordinary characters here: nothing walks a tag, and `list {tag}` matches it exactly. */
  static tag(cap: string, value: unknown, what = 'tag'): string {
    const one = Args.string(cap, value, what, false).replace(/\s+/g, ' ');
    if (one.length > 64) Args.wrong(cap, `${what} cannot be longer than 64 characters`);

    return one;
  }

  /** A `tag` left out is not the same as `tag: ''`: absent is no filter at all, `''` is the documents
   *  that carry no tag. Only a value that was sent is normalized. */
  private static givenTag(cap: string, value: unknown): string | undefined {
    return value === undefined ? undefined : Args.tag(cap, value);
  }

  static list(args: ToolArgs): Args.List {
    return { tag: Args.givenTag('list', args.tag) };
  }

  static get(args: ToolArgs): Args.Get {
    return { id: Args.integer('get', args.id, 'id') };
  }

  static read(args: ToolArgs): Args.Read {
    return {
      id: Args.integer('read', args.id, 'id'),
      offset: Args.count(args.offset),
      limit: Args.count(args.limit),
    };
  }

  static search(args: ToolArgs): Args.Search {
    // The query is used exactly as it was sent -- trimmed it would be another search (`"beta "`
    // is `beta` and a space). A missing query is refused like any other required argument.
    const query = Args.raw('search', args.query, 'query');
    if (query === '')
      Args.wrong('search', 'search wants a query to look for (query cannot be empty)');

    return {
      query,
      tag: Args.givenTag('search', args.tag),
      regex: Args.flag('search', args.regex, 'regex'),
      id: Args.optionalId('search', args.id),
    };
  }

  static add(args: ToolArgs): Args.Add {
    const title = Args.string('add', args.title, 'title');
    if (title === '') Args.wrong('add', 'notes.add wants a title');

    return {
      title,
      text: args.text === undefined ? undefined : Args.raw('add', args.text, 'text'),
      tag: Args.givenTag('add', args.tag),
    };
  }

  static rewrite(args: ToolArgs): Args.Rewrite {
    const parsed: Args.Rewrite = { id: Args.integer('rewrite', args.id, 'id') };
    if (args.title !== undefined) {
      const title = Args.string('rewrite', args.title, 'title');
      if (title === '') Args.wrong('rewrite', 'rewrite title cannot be empty');
      parsed.title = title;
    }
    if (args.text !== undefined) parsed.text = Args.raw('rewrite', args.text, 'text');
    if (args.tag !== undefined) parsed.tag = Args.tag('rewrite', args.tag);
    if (parsed.title === undefined && parsed.text === undefined && parsed.tag === undefined)
      Args.wrong('rewrite', 'rewrite wants a title, text or tag to change');
    parsed.expectedRevision = Args.expected('rewrite', args.expectedRevision);

    return parsed;
  }

  static edit(args: ToolArgs): Args.Edit {
    const id = Args.integer('edit', args.id, 'id');
    const old = Args.raw('edit', args.old, 'old');
    if (old === '') Args.wrong('edit', 'edit needs the old text to replace (old cannot be empty)');

    return {
      id,
      old,
      new: args.new === undefined ? undefined : Args.raw('edit', args.new, 'new'),
      regex: Args.flag('edit', args.regex, 'regex'),
      replaceAll: args.replaceAll === true,
      expectedRevision: Args.expected('edit', args.expectedRevision),
    };
  }

  static append(args: ToolArgs): Args.Append {
    const id = Args.integer('append', args.id, 'id');
    const text = Args.raw('append', args.text, 'text');
    if (text === '') Args.wrong('append', 'append wants the text to add');

    return { id, text, expectedRevision: Args.expected('append', args.expectedRevision) };
  }

  static delete(args: ToolArgs): Args.Delete {
    return {
      id: Args.integer('delete', args.id, 'id'),
      expectedRevision: Args.expected('delete', args.expectedRevision),
    };
  }
}

/** The checked arguments of each capability: what a method of `NotesNode` takes, never the wire's
 *  `ToolArgs`. `handle` reads the JSON into one of these with `Args.<cap>(args)`. */
export namespace Args {
  export type List = { tag?: string };
  export type Get = { id: number };
  export type Read = { id: number; offset?: number; limit?: number };
  export type Search = { query: string; tag?: string; regex: boolean; id?: number };
  export type Add = { title: string; text?: string; tag?: string };
  export type Rewrite = {
    id: number;
    title?: string;
    text?: string;
    tag?: string;
    expectedRevision?: number;
  };
  export type Edit = {
    id: number;
    old: string;
    new?: string;
    regex: boolean;
    replaceAll: boolean;
    expectedRevision?: number;
  };
  export type Append = { id: number; text: string; expectedRevision?: number };
  export type Delete = { id: number; expectedRevision?: number };
}

/** How many characters a body has — the one unit this node measures in: `chars` in a summary, the
 *  `offset`/`limit` `read` counts in, the marker a cut-off read ends with, and the 10M limit a
 *  write is checked against are all this same number. */
function charsOf(body: string): number {
  return body.length;
}

/** How many lines a document has. An empty document has none (not one empty line), and a body ending
 *  in a newline has one more. */
function linesOf(body: string): number {
  return body === '' ? 0 : body.split('\n').length;
}

/** How many characters of a body `get` shows. Enough to tell two documents apart, too little to
 *  spend a turn's context on — the whole body is what `read` is for. */
const PREVIEW_CHARS = 10;

/** The first PREVIEW_CHARS characters of a body, cut where the last of them ends: an ellipsis
 *  saying there is more, and `chars` in the answer saying how much more. A body of that many
 *  characters or fewer comes back whole, with no ellipsis. */
function previewOf(body: string): string {
  return body.length <= PREVIEW_CHARS ? body : `${body.slice(0, PREVIEW_CHARS)}…`;
}

/** `limit` characters of a document from the 0-based character `offset` — the same offset and the
 *  same unit `search` reports, so a hit can be read back with `read {id, offset: match.offset}`.
 *  A text cut short says where it stopped; the last chunk says nothing extra. */
function chunk(body: string, offset?: number, limit?: number): string {
  if (offset === undefined && limit === undefined) return body;

  const start = Math.max(offset ?? 0, 0);
  const end = limit === undefined ? body.length : start + Math.max(limit, 0);
  const part = body.slice(start, end);
  if (end < body.length)
    return `${part}\n… (${body.length} characters in all; this stops at character ${end})`;

  return part;
}

/** The one size this node enforces, on every path that writes text: a document has to fit in a
 *  read. Without it the bounded `read` above would be the only thing between a model and a
 *  document it cannot afford to look at. */
function checked(body: string): string {
  const chars = charsOf(body);
  if (chars > MAX_DOC_CHARS)
    throw new Error(`the document is ${chars} characters, over the ${MAX_DOC_CHARS} limit`);

  return body;
}

/** The tag a document was stored with. Missing (or not a string) is "no tag": every document
 *  written before tags existed has none, and an old field must not throw a store away. This reads
 *  the store, not a call's argument — `Args.tag` is the one that checks what a caller sent. */
function tagOf(value: unknown): string {
  const stored = (value as Partial<Memo>).tag;
  return typeof stored === 'string' ? stored : '';
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A history unit that was not at the revision a write named: someone else wrote first. The bus
 *  carries an error as its message, so the two ends agree on the words history itself uses. */
function isConflict(error: unknown): boolean {
  return /changed concurrently/.test(message(error));
}

/** The unit is not there at all — the other way a revision-named write is refused. */
function isMissing(error: unknown): boolean {
  return /does not exist/.test(message(error));
}

/** The words history answers with when there is no history node on this bus at all. */
function isNoHistory(error: unknown): boolean {
  return /no such node|no node provides|unknown node|not registered/i.test(message(error));
}

/** Every place `needle` appears in `text` as itself: left to right, non-overlapping, case exact.
 *  An empty needle has no places -- `search` refuses an empty query and `edit` an empty `old`. */
function literalPlaces(needle: string, text: string): number[] {
  const places: number[] = [];
  if (needle === '') return places;
  let from = 0;
  while (from <= text.length) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    places.push(at);
    from = at + needle.length;
  }

  return places;
}

/** Every place an RE2 pattern matches in `text`: the walk `replaceAll` itself takes, so the count
 *  is exactly how many replacements follow from it. */
function regexPlaces(pattern: RE2JS, text: string): number[] {
  const places: number[] = [];
  const matcher = pattern.matcher(text);
  while (matcher.find()) places.push(matcher.start());

  return places;
}

/** The pattern a query would be, or `undefined` when RE2 cannot compile it -- for the hint a
 *  failed search or edit gives, where a string that is not a pattern has no other reading. */
function compileQuiet(query: string): RE2JS | undefined {
  try {
    return RE2JS.compile(query, RE2JS.CASE_INSENSITIVE | RE2JS.MULTILINE);
  } catch {
    return undefined;
  }
}

/** What `edit` says when `old` was not found: how it was read, and -- when the other reading would
 *  have found it -- the other reading named. The hint is words only: the edit wrote nothing. */
function noMatchText(args: Args.Edit, id: number, text: string): string {
  if (args.regex) {
    const literal = literalPlaces(args.old, text);
    if (literal.length > 0)
      return (
        `there is no such text in the document id=${id} (old was read as a regular expression; ` +
        `as literal text it appears at offset ${literal[0]} -- drop regex:true)`
      );

    return `there is no such text in the document id=${id} (old was read as a regular expression)`;
  }

  const pattern = compileQuiet(args.old);
  if (pattern !== undefined && regexPlaces(pattern, text).length > 0)
    return (
      `there is no such text in the document id=${id} (old was read literally; ` +
      `as a regular expression it would match -- pass regex:true)`
    );

  return (
    `there is no such text in the document id=${id} (old was read literally; ` +
    `pass regex:true for a pattern)`
  );
}

/** The complaint when `old` is in the document more than once and `replaceAll` was not asked for:
 *  where the places are, so a next call can name one of them. */
function tooManyText(id: number, places: number[]): string {
  return (
    `old appears ${places.length} times in the document id=${id} at offsets ${places.join(', ')}: ` +
    `give more context, or pass replaceAll:true`
  );
}

/** The words for a write that named a revision the document is not at. */
function conflictText(id: number, expected: number, found: number): string {
  return (
    `conflict: memo id=${id} has changed (expected revision ${expected}, found ${found}); ` +
    `reload it, or send expectedRevision=${found} to overwrite`
  );
}

/** notes: keeps the documents and answers questions about them. Nothing is held between calls: a
 *  capability reads the units it needs from the history node, changes what it was asked to change,
 *  and writes that back. The host builds one instance per call, so there is nothing here that could
 *  be stale — a restart, a second process and a call that arrives while another is in flight all
 *  read the same units.
 *
 *  Storage, under this node's own name in the history node:
 *
 *    memos        { ids: number[], nextId: number }   the index: which documents exist, and the
 *                                                      id the next `add` will take
 *    memos.<id>   Memo                                one document, body and tag together
 *
 *  There is no `memos` unit yet in an empty store: the first `add` lays both units down. The unit
 *  is still called `memos` — renaming the node does not have to rename the data — but the history
 *  node files units under the caller's node name, and the data written before the rename sits under
 *  `memory`. This node cannot read another name's units (that is what keeps one node's transcript
 *  out of another node's reach), so the old store is copied once, by the history node's own store,
 *  with `scripts/migrate-memos-from-memory.mjs` — see docs/deployment.md. A snapshot written before
 *  documents had a unit each (one `memos` unit holding every body) is migrated the first time it is
 *  read: one unit per document, then the index.
 *
 *  Concurrency: every write names the revision it read, and history's own `expectedRevision` is
 *  what makes it atomic. A writer that landed in between is caught rather than overwritten: a
 *  change sent without `expectedRevision` is re-applied to what is there now and retried (last one
 *  wins, nothing lost), a change sent with one is the conflict the caller asked to hear about, and
 *  the index — the one unit two adds, or a delete and an add, can both want — is updated the same
 *  way. */
export class NotesNode extends Node {
  readonly handlers: NodeHandlers;

  constructor(ctx: NodeContext) {
    super(ctx);
    this.handlers = Object.fromEntries(
      [...NAMES, PANEL].map((cap) => [
        cap,
        async (args: ToolArgs) => {
          // The page is content, not a read of the store: it is handed out without touching history.
          // Its words are painted in the language the shell asked for, and the resource travels in
          // the page so the browser half can redraw it when the reader changes language.
          if (cap === PANEL)
            return paintPage(PAGE, RESOURCE, args).replace('__NODE__', () =>
              JSON.stringify(NODE_ID).slice(1, -1),
            );
          return await this.handle(cap, args);
        },
      ]),
    ) as NodeHandlers;
  }

  /** Reads return document data — summaries for `list`, places for `search`, an entry for `get`,
   *  text for `read`; writes return confirmation text. This is where the wire's JSON is parsed: the
   *  dispatch reads the arguments of the capability it is calling through `Args.<cap>(args)` into the
   *  concrete `Args.X` type, so every method below takes checked values and never a `ToolArgs`. A
   *  call that does not parse is refused there, with the whole shape of the call in the message. */
  private async handle(
    cap: string,
    args: ToolArgs,
  ): Promise<Summary[] | Result | GetResult | TagCount[] | string> {
    if (cap === 'list') return await this.list(Args.list(args));
    if (cap === 'get') return await this.get(Args.get(args));
    if (cap === 'read') return await this.read(Args.read(args));
    if (cap === 'search') return await this.search(Args.search(args));
    if (cap === 'tags') return await this.tags();
    if (cap === 'add') return await this.add(Args.add(args));
    if (cap === 'rewrite') return await this.rewrite(Args.rewrite(args));
    if (cap === 'edit') return await this.edit(Args.edit(args));
    if (cap === 'append') return await this.append(Args.append(args));
    if (cap === 'delete') return await this.remove(Args.delete(args));
    throw new Error(`notes only provides ${NAMES.join('/')}/ui (got "${cap}")`);
  }

  /** The documents, newest first, as summaries — one per document, body excluded on purpose (that
   *  is what `get` is for). `tag` keeps the ones filed under exactly that label; it is a label, so
   *  `work` does not reach `work/reports` the way a folder argument used to. */
  async list(args: Args.List): Promise<Summary[]> {
    const entries = await this.documents();
    const scoped =
      args.tag === undefined ? entries : entries.filter((memo) => memo.tag === args.tag);
    return scoped.map((memo) => this.summary(memo));
  }

  /** The entry, with the first 10 characters of its body and the body's length in characters: what a
   *  writer keeps to send back as `expectedRevision`, what tells a page whether the copy it holds
   *  is still the current one, and what says how much text `read` still has to hand out. The
   *  whole body is one `read {id}` away — `get` is the entry, not the document. */
  async get(args: Args.Get): Promise<GetResult> {
    const memo = await this.find(args.id);
    return { ...memo, text: previewOf(memo.text), chars: charsOf(memo.text) };
  }

  /** The text of one document from a character offset, at most `limit` characters — the file half of
   *  `get`, which is the entry half. */
  async read(args: Args.Read): Promise<string> {
    return chunk((await this.find(args.id)).text, args.offset, args.limit);
  }

  /** Where a query appears: one entry per document that has it, with the places. `tag` narrows it
   *  the way `list` does (exactly that label), `id` narrows it to that one document (given both,
   *  both apply), and the text is what is searched — not the title, not the tag.
   *
   *  The query is literal text unless `regex: true`, which reads it as an
   *  [RE2](https://github.com/google/re2)-syntax regular expression (`re2js`), matched
   *  case-insensitively with `^`/`$` at line boundaries — a pattern, not a literal string (`a.b`
   *  is any character between `a` and `b`), and a pattern RE2 cannot compile (an unbalanced
   *  group, a backreference, lookaround) is refused, with RE2's own reason, rather than searched
   *  as text. The query is used exactly as it was sent: not trimmed, so `"beta "` is `beta` and
   *  a space — and an empty one is refused (listing documents is `list`'s job). What comes back is
   *  the document's own text.
   *
   *  When nothing matched the reading the call asked for, `warning` names the other reading if it
   *  would have found something -- a hint to read, not a search that was run for the caller. */
  async search(args: Args.Search): Promise<Result> {
    const scope = args.tag;
    const all = await this.documents();
    if (args.id !== undefined && !all.some((memo) => memo.id === args.id)) {
      throw new Error(`no memo with id=${args.id}`);
    }
    const scoped = all.filter(
      (memo) =>
        (args.id === undefined || memo.id === args.id) && (scope === undefined || memo.tag === scope),
    );

    if (!args.regex) {
      const hits = scoped
        .map((memo) => this.literalHit(memo, args.query))
        .filter((hit) => hit.matchCount > 0);
      if (hits.length > 0) return { docs: hits.length, hits };

      // Nothing was found the way the call asked for. The other reading is named as a warning and
      // nothing else: no search is run for the caller.
      const pattern = compileQuiet(args.query);
      const would =
        pattern === undefined
          ? 0
          : scoped.filter((memo) => regexPlaces(pattern, memo.text).length > 0).length;

      return would === 0
        ? { docs: 0, hits: [] }
        : {
            docs: 0,
            hits: [],
            warning:
              `no literal match; as a regular expression it would match ${would} document(s) ` +
              `-- pass regex:true to search as a pattern`,
          };
    }

    let pattern: RE2JS;
    try {
      pattern = RE2JS.compile(args.query, RE2JS.CASE_INSENSITIVE | RE2JS.MULTILINE);
    } catch (e) {
      // re2js names the piece it stopped on — an unbalanced group, or a construct RE2 cannot run —
      // and that name is what whoever wrote the pattern needs to fix it.
      throw new Error(
        `query is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    const hits = scoped.map((memo) => this.hits(memo, pattern)).filter((hit) => hit.matchCount > 0);
    if (hits.length > 0) return { docs: hits.length, hits };

    const literal = scoped.filter((memo) => literalPlaces(args.query, memo.text).length > 0).length;
    return literal === 0
      ? { docs: 0, hits: [] }
      : {
          docs: 0,
          hits: [],
          warning:
            `no regular-expression match; as literal text it appears in ${literal} document(s) ` +
            `-- drop regex:true`,
        };
  }

  /** The places a literal query appears in one document: the shape `hits` has, with the document's
   *  own characters as the match. */
  private literalHit(memo: Entry, query: string): Hit {
    const places = literalPlaces(query, memo.text);
    const shown = places.slice(0, MATCHES_PER_DOC);
    return {
      ...this.summary(memo),
      matchCount: places.length,
      matches: shown.map((at) => ({ offset: at, match: memo.text.slice(at, at + query.length) })),
      ...(places.length > shown.length ? { more: places.length - shown.length } : {}),
    };
  }

  /** Every place one pattern appears in one document, of which MATCHES_PER_DOC are kept — the total
   *  in `matchCount`, so a cut-off answer still says how many there were. A match that consumed
   *  nothing (`a*` over text with no `a`, `^`) is not a place: it would put a hit at every position
   *  in the document and say nothing about where the pattern is. */
  private hits(memo: Entry, pattern: RE2JS): Hit {
    const matcher = pattern.matcher(memo.text);
    const matches: Match[] = [];
    let count = 0;
    let from = 0;
    while (from <= memo.text.length && matcher.find(from)) {
      const at = matcher.start();
      const end = matcher.end();
      if (end > at) {
        count += 1;
        if (matches.length < MATCHES_PER_DOC)
          matches.push({ offset: at, match: memo.text.slice(at, end) });
      }
      // The step String.prototype.matchAll takes: past a match that consumed something, and one
      // character past an empty one, so the walk always moves on.
      from = end > at ? end : at + 1;
    }

    return {
      ...this.summary(memo),
      matchCount: count,
      matches,
      ...(count > matches.length ? { more: count - matches.length } : {}),
    };
  }

  /** Every tag in use, alphabetical, with how many documents carry it — `''` (no tag) included when
   *  there are untagged documents. Nothing is stored for a tag: it exists because a document has
   *  it. The counts are exact — one document has one tag, and a tag is a label, not a path, so
   *  nothing counts into anything. */
  async tags(): Promise<TagCount[]> {
    const counts = new Map<string, number>();
    for (const memo of await this.documents())
      counts.set(memo.tag, (counts.get(memo.tag) ?? 0) + 1);

    return [...counts]
      .map(([tag, count]) => ({ tag, count }))
      .sort((left, right) => left.tag.localeCompare(right.tag));
  }

  /** A new document: the next id is reserved in the index first — the index's own revision is the
   *  lock, so two adds at once cannot both believe they are next — and then the document's unit is
   *  created against revision 0 (it must not exist yet). A reservation that loses the race reads
   *  the index again and takes the id after it. */
  async add(args: Args.Add): Promise<string> {
    const body: Omit<Memo, 'id'> = {
      title: args.title,
      text: checked(args.text ?? ''),
      tag: args.tag ?? '',
      at: new Date().toISOString(),
    };

    let memo: Entry | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && memo === null; attempt += 1) {
      const { index, revision } = await this.readIndex();
      const id = index.nextId;
      try {
        await this.saveUnit(HISTORY_UNIT, { ids: [...index.ids, id], nextId: id + 1 }, revision);
      } catch (error) {
        if (!isConflict(error) && !isMissing(error)) throw this.historyError('save', error);
        continue; // the index moved under the reservation: read it again for the id after
      }

      try {
        const saved = await this.saveUnit(memoUnit(id), { ...body, id }, 0);
        memo = { ...body, id, revision: saved.revision };
      } catch (error) {
        if (!isConflict(error) && !isMissing(error)) throw this.historyError('save', error);
        // The id is reserved and a unit is already at it: nothing this call can do but say so.
        throw new Error(`notes could not save the new document id=${id}: ${message(error)}`);
      }
    }
    if (memo === null)
      throw new Error(`notes could not reserve an id after ${MAX_ATTEMPTS} attempts`);

    await this.announce();
    return `added id=${memo.id} rev=${memo.revision}: ${memo.title} (chars=${charsOf(memo.text)})`;
  }

  /** Only the fields that were sent are touched, so a partial rewrite is a normal rewrite. With
   *  `expectedRevision` it is also a conditional one: a document that moved on since that revision
   *  is a conflict, and the answer says which revision it is at now — the caller reloads, or sends
   *  that number to overwrite on purpose. */
  async rewrite(args: Args.Rewrite): Promise<string> {
    const memo = await this.update(args.id, args.expectedRevision, (stored) => {
      if (args.title !== undefined) stored.title = args.title;
      if (args.text !== undefined) stored.text = args.text;
      if (args.tag !== undefined) stored.tag = args.tag;
    });
    await this.announce();
    return `rewrote id=${memo.id} rev=${memo.revision}: ${memo.title} (chars=${charsOf(memo.text)})`;
  }

  /** edit: replace `old` inside the text. Without `regex`, both `old` and `new` are text: `old` is
   *  looked for as the characters it is (case exact, left to right, non-overlapping) and `new` is
   *  written as it stands -- no `$` is expanded. With `regex: true` `old` is an RE2 pattern (the
   *  same engine and the same two flags `search` compiles: case-insensitive, `^`/`$` at line ends)
   *  and `new` is a replacement template, the way `String.prototype.replace` reads one: `$1` a
   *  captured group, `$&` the whole match, `$$` a literal `$`; a `$` naming no group is kept as
   *  typed.
   *
   *  Either way the two complaints are the same (no such text / not unique) and each says how `old`
   *  was read: when the other reading would have found it, the message names that too -- as a hint
   *  to read, never as work done for the caller. A pattern that cannot be compiled says so in
   *  RE2's own words, before anything is read or written. The answer carries the document's length
   *  in characters (`chars`), the unit the size bound is in, so a model sees how close the note is
   *  to the limit without another `get`.
   *
   *  A pattern that can match nothing (`x*`, `^`) matches at every position it can, and each of
   *  those is counted and replaced like any other match -- `search` ignores empty matches because
   *  it reports *places*, while an edit has to answer for what it replaced. */
  async edit(args: Args.Edit): Promise<string> {
    let replacements = 0;
    const memo = await this.update(args.id, args.expectedRevision, (stored) => {
      let pattern: RE2JS | undefined;
      if (args.regex) {
        try {
          pattern = RE2JS.compile(args.old, RE2JS.CASE_INSENSITIVE | RE2JS.MULTILINE);
        } catch (e) {
          // re2js names the piece it stopped on — an unbalanced group, or a construct RE2 cannot
          // run — and that name is what whoever wrote the pattern needs to fix it.
          throw new Error(`old is not a valid regular expression: ${message(e)}`);
        }
      }

      const places =
        pattern === undefined
          ? literalPlaces(args.old, stored.text)
          : regexPlaces(pattern, stored.text);
      if (places.length === 0) throw new Error(noMatchText(args, stored.id, stored.text));
      if (places.length > 1 && !args.replaceAll) throw new Error(tooManyText(stored.id, places));

      const replacement = args.new ?? '';
      if (pattern === undefined) {
        // Right to left, so the places still to the left keep the offsets they were found at.
        let text = stored.text;
        for (const at of [...places].reverse())
          text = text.slice(0, at) + replacement + text.slice(at + args.old.length);
        stored.text = text;
      } else {
        const matcher = pattern.matcher(stored.text);
        stored.text = args.replaceAll
          ? matcher.replaceAll(replacement)
          : matcher.replaceFirst(replacement);
      }
      replacements = places.length;
    });
    await this.announce();
    return `edited id=${memo.id} rev=${memo.revision} (${replacements} replacement${replacements === 1 ? '' : 's'}): ${memo.title} (chars=${charsOf(memo.text)})`;
  }

  /** append: one more line at the end — `>>` for a document. A body that does not end in a newline
   *  gets one first, so appending twice can never glue two entries into the same line. */
  async append(args: Args.Append): Promise<string> {
    const memo = await this.update(args.id, args.expectedRevision, (stored) => {
      const separator = stored.text === '' || stored.text.endsWith('\n') ? '' : '\n';
      stored.text = `${stored.text}${separator}${args.text}`;
    });
    await this.announce();
    return `appended to id=${memo.id} rev=${memo.revision} (+${charsOf(args.text)} characters): ${memo.title} (chars=${charsOf(memo.text)})`;
  }

  /** Throw the document away: its unit first, so a document the index still lists is one whose
   *  unit is already gone, then its id out of the index. */
  async remove(args: Args.Delete): Promise<string> {
    const memo = await this.find(args.id);
    if (args.expectedRevision !== undefined && args.expectedRevision !== memo.revision)
      throw new Error(conflictText(args.id, args.expectedRevision, memo.revision));
    await this.drop(memo.id);
    await this.updateIndex((index) => ({
      ids: index.ids.filter((each) => each !== memo.id),
      nextId: index.nextId,
    }));
    await this.announce();
    return `deleted id=${memo.id}: ${memo.title}`;
  }

  /** Read one document, apply `change` to it, and write it back against the revision it was read
   *  at — history's own `expectedRevision` is what makes the write atomic, so a writer that landed
   *  in between is caught rather than overwritten. A change with no `expectedRevision` from the
   *  caller is re-applied to what is there now and tried again (last one wins, nothing lost); with
   *  one, a writer that got there first is the conflict the caller asked to hear about. */
  private async update(
    id: number,
    expectedRevision: number | undefined,
    change: (memo: Memo) => void,
  ): Promise<Entry> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const found = await this.find(id);
      if (expectedRevision !== undefined && expectedRevision !== found.revision)
        throw new Error(conflictText(id, expectedRevision, found.revision));

      const next: Memo = {
        id: found.id,
        title: found.title,
        text: found.text,
        tag: found.tag,
        at: new Date().toISOString(),
      };
      change(next);
      next.text = checked(next.text);

      try {
        const saved = await this.saveUnit(memoUnit(id), next, found.revision);
        return { ...next, revision: saved.revision };
      } catch (error) {
        if (!isConflict(error) && !isMissing(error)) throw this.historyError('save', error);
        if (expectedRevision !== undefined) {
          const moved = await this.loadUnit(memoUnit(id));
          throw new Error(conflictText(id, expectedRevision, moved?.revision ?? 0));
        }
      }
    }
    throw new Error(`notes could not save memo id=${id} after ${MAX_ATTEMPTS} attempts`);
  }

  /** Take one document's unit away. A unit that moved under the delete is read again and the
   *  delete retried, because "delete this" does not care which revision it was on — only that the
   *  delete it sends names the one the unit is at. */
  private async drop(id: number): Promise<void> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const unit = await this.loadUnit(memoUnit(id));
      if (unit === null) return;
      try {
        await this.deleteUnit(memoUnit(id), unit.revision);
        return;
      } catch (error) {
        if (isMissing(error)) return;
        if (!isConflict(error)) throw this.historyError('delete', error);
      }
    }
    throw new Error(`notes could not delete memo id=${id}: it kept changing`);
  }

  /** Every document, newest first, with the revision its unit is at. The index says which ids
   *  exist; each one is read back here, because the body, the tag and the size live in the
   *  document's own unit. An id whose unit is gone is left out: the document is not there. */
  private async documents(): Promise<Entry[]> {
    const { index } = await this.readIndex();
    const found = await Promise.all(
      index.ids.map(async (id): Promise<Entry | null> => {
        const unit = await this.loadUnit(memoUnit(id));
        if (unit === null) return null;
        const memo = this.validMemo(unit.meta);
        if (memo.id !== id) throw new Error(`notes history memo id mismatch for id=${id}`);
        return { ...memo, revision: unit.revision };
      }),
    );

    return found
      .filter((entry): entry is Entry => entry !== null)
      .sort((left, right) => right.id - left.id);
  }

  /** One document, with the revision its unit is at. A document that is not there is an error
   *  naming the id: an answer would be a document the caller could believe in. */
  private async find(id: number): Promise<Entry> {
    const unit = await this.loadUnit(memoUnit(id));
    if (unit === null) throw new Error(`no memo with id=${id}`);
    const memo = this.validMemo(unit.meta);
    if (memo.id !== id) throw new Error(`notes history memo id mismatch for id=${id}`);
    return { ...memo, revision: unit.revision };
  }

  /** One document as the list and the search show it: no body, but its length in characters, its
   *  lines and the revision it is at. */
  private summary(memo: Entry): Summary {
    return {
      id: memo.id,
      title: memo.title,
      tag: memo.tag,
      chars: charsOf(memo.text),
      lines: linesOf(memo.text),
      at: memo.at,
      revision: memo.revision,
    };
  }

  /** Tell the bus the list changed, under this node's own id as the topic. The event carries the
   *  summaries — the page treats it as a doorbell and asks again, and a body belongs to `get`, not
   *  to every open listener. The topic is the node's name, so the old `memory` topic is not kept:
   *  the bus keys an event by (publishing node, topic), and publishing under a name this node no
   *  longer has would need a second registration at `memory` — a node that answers where it is not
   *  served. A subscriber left on `memory` has to follow the rename to `notes`. */
  private async announce(): Promise<void> {
    const summaries = (await this.documents()).map((memo) => this.summary(memo));
    this.ctx.publish(NODE_ID, summaries);
  }

  /** The index as history holds it, with the revision it is at — 0 when the unit does not exist
   *  yet, which is how the first write says "only if nothing is there". A snapshot written before
   *  documents had a unit each is migrated here, the first time any call reads it. */
  private async readIndex(): Promise<{ index: NotesIndex; revision: number }> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const loaded = await this.loadUnit(HISTORY_UNIT);
      if (loaded === null) return { index: { ids: [], nextId: 1 }, revision: 0 };
      if (!this.isLegacyState(loaded.meta))
        return { index: this.indexOf(loaded.meta), revision: loaded.revision };
      try {
        return await this.migrate(loaded);
      } catch (error) {
        if (!isConflict(error) && !isMissing(error)) throw this.historyError('save', error);
      }
    }
    throw new Error(`notes could not read its index after ${MAX_ATTEMPTS} attempts`);
  }

  /** Change the index and save it against the revision it was read at. A lost race re-reads the
   *  index, applies the change to what is there now, and tries again — a bounded number of times,
   *  and only then does it give up and say so. */
  private async updateIndex(change: (index: NotesIndex) => NotesIndex): Promise<NotesIndex> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const { index, revision } = await this.readIndex();
      const next = change({ ids: [...index.ids], nextId: index.nextId });
      try {
        await this.saveUnit(HISTORY_UNIT, next, revision);
        return next;
      } catch (error) {
        if (!isConflict(error) && !isMissing(error)) throw this.historyError('save', error);
        lastError = error;
      }
    }
    throw new Error(
      `notes could not update its index after ${MAX_ATTEMPTS} attempts: ${message(lastError)}`,
    );
  }

  /** The index a snapshot from before documents had a unit each stands for, written out as one
   *  unit per document plus the index itself. The index save names the snapshot's revision, so a
   *  caller that read the same snapshot at the same moment does not write it twice. */
  private async migrate(loaded: HistoryUnit): Promise<{ index: NotesIndex; revision: number }> {
    const state = loaded.meta as LegacyNotesState;
    if (!Number.isSafeInteger(state.nextId) || state.nextId < 1)
      throw new Error('invalid legacy notes history');
    const memos = state.memos.map((memo) => this.validMemo(memo));
    if (memos.some((memo) => memo.id >= state.nextId))
      throw new Error('invalid next id in legacy notes history');

    for (const memo of memos) await this.saveUnit(memoUnit(memo.id), memo);
    const index: NotesIndex = { ids: memos.map((memo) => memo.id), nextId: state.nextId };
    const saved = await this.saveUnit(HISTORY_UNIT, index, loaded.revision);
    return { index, revision: saved.revision };
  }

  private indexOf(value: unknown): NotesIndex {
    if (typeof value !== 'object' || value === null) throw new Error('invalid notes history index');
    const index = value as Partial<NotesIndex>;
    if (
      !Array.isArray(index.ids) ||
      index.ids.some((id) => !Number.isSafeInteger(id) || id < 1) ||
      new Set(index.ids).size !== index.ids.length ||
      !Number.isSafeInteger(index.nextId) ||
      index.nextId! < 1 ||
      index.ids.some((id) => id >= index.nextId!)
    ) {
      throw new Error('invalid notes history index');
    }
    return { ids: [...index.ids], nextId: index.nextId! };
  }

  private isLegacyState(value: unknown): value is LegacyNotesState {
    return (
      typeof value === 'object' &&
      value !== null &&
      Array.isArray((value as LegacyNotesState).memos)
    );
  }

  private validMemo(value: unknown): Memo {
    if (
      typeof value !== 'object' ||
      value === null ||
      !Number.isSafeInteger((value as Memo).id) ||
      (value as Memo).id < 1 ||
      typeof (value as Memo).title !== 'string' ||
      typeof (value as Memo).text !== 'string' ||
      typeof (value as Memo).at !== 'string' ||
      (tagOf(value) !== '' && typeof (value as Memo).tag !== 'string')
    ) {
      throw new Error('invalid memo in notes history');
    }
    return { ...(value as Memo), tag: tagOf(value) };
  }

  private async loadUnit(unitId: string): Promise<HistoryUnit | null> {
    try {
      const loaded = await this.ctx.call<LoadedHistory>('history', 'load', { unitId });
      return loaded.unit;
    } catch (error) {
      throw this.historyError('load', error);
    }
  }

  /** Raw on purpose: the caller decides what a conflict means (a retry for the index, a refusal for
   *  a document). Everything else is wrapped where it is thrown. */
  private async saveUnit(
    unitId: string,
    meta: unknown,
    expectedRevision?: number,
  ): Promise<HistoryUnit> {
    const saved = await this.ctx.call<SavedHistory>('history', 'save', {
      unitId,
      meta,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    });
    return saved.unit;
  }

  /** Raw for the same reason as `saveUnit`: the revision it was refused for is the caller's to fix. */
  private async deleteUnit(unitId: string, expectedRevision: number): Promise<void> {
    await this.ctx.call('history', 'delete', { unitId, expectedRevision });
  }

  /** What a caller reads instead of a bus error: which operation failed, and — when the reason is
   *  that there is no history node at all — the one sentence that says why nothing can be stored. */
  private historyError(operation: string, error: unknown): Error {
    const detail = message(error);
    if (isNoHistory(error))
      return new Error(
        `notes keeps every document in the history node, and this bus has none ` +
          `(${operation} failed: ${detail})`,
      );
    return new Error(`notes could not ${operation} a unit in history: ${detail}`);
  }
}

export default NotesNode;
