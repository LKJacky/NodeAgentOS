// notes: a document store living on the bus. Every memo is one document, and the capabilities are
// the operations a shell gives a text file: read it in chunks, replace a snippet inside it, append a
// line, search it for a place, keep it under a tag. Its documents are stored through the history node when one
// is available, and remain usable as process-local state when it is not.
//
// Eleven capabilities, all about those documents:
//
//   read {id, offset?, limit?}      the document's text from a character offset (0-based), at most
//                                   `limit` characters, with a marker saying where it stopped
//   list {tag?}                     one summary per document (no body), newest first
//   get {id}                        one document's entry, body included — the way to the text
//   search {query, tag?}            where a regular expression appears: character offset and the text
//   tags                            every tag in use, with how many documents carry it
//   add {title, text?, tag?}        a new document
//   rewrite {id, title?, text?, tag?, expectedRevision?}
//                                   rewrite the fields that were sent
//   edit {id, old, new?, replaceAll?}     literal snippet replacement inside the text
//   append {id, text}               add a line at the end of the text
//   delete {id}                     throw the document away
//
// list and search hand back **summaries and places, never bodies**: a body is what `get` is for,
// and what `read` chunks. That is deliberate — a summary costs a few dozen bytes, so a model can
// look at the whole store and then ask for the one document it wants, while a search answer says
// *where* each hit is (its character offset, and the text it matched) instead of shipping the text
// again.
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
// Every document also carries a **revision**: the count of writes to it, which is the history unit's
// own revision when there is one. `get` and every summary say which revision the document is at, a
// write answers with the revision it left behind, and `rewrite` can be told which revision it expects
// — `expectedRevision`. A document that is not at that revision is a **conflict**, answered as an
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

/** A document without its body: what `list` and `search` hand back. `bytes` is the body's UTF-8
 *  length — the same unit as the size bound below — and `lines` how many lines the document has.
 *  `revision` is how many times the document has been written: a page keeps it beside the copy it
 *  is showing, and the event announcing every write carries it too, so "has this document moved
 *  on since I read it" is a number the reader can compare instead of a guess. */
export type Summary = {
  id: number;
  title: string;
  tag: string;
  bytes: number;
  lines: number;
  at: string;
  revision: number;
};

/** One document as `get` hands it out: the entry itself and the revision it is at. A writer that
 *  sends that revision back as `expectedRevision` is saying "only if nothing moved since I read
 *  it" — which is the difference between a conflict being reported and a change being overwritten. */
export type Entry = Memo & { revision: number };

/** One place a query appears: 0-based character `offset` from the start of the document — the same
 *  unit `slice(offset, offset + match.length)` takes, so a caller can cut the text at the hit — and
 *  `match`, the text the pattern matched, in the document's own case. */
export type Match = { offset: number; match: string };

/** One document a query appears in: its summary, how many matches it holds, and the first few. */
export type Hit = Summary & { matchCount: number; matches: Match[] };

/** The answer to `search`: `docs` (the number of documents that matched) and one entry per one of
 *  them, newest first. There is no cap on documents — the store is small enough that a cap would
 *  only hide which documents hold the answer — so `docs` is always `hits.length`. */
export type Result = { docs: number; hits: Hit[] };

/** One tag in use, and how many documents carry it. */
export type TagCount = { tag: string; count: number };

/** Bytes of one document this node will hold. Documents are written by a model, so the bound is
 *  checked on the way in: that is what makes `read` safe on the way out, without it a made-up
 *  "limit" would be the only thing between the model and a megabyte of its own text. */
const MAX_DOC_BYTES = 256 * 1024;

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

type NotesIndex = { ids: number[]; nextId: number };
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

/** Memos the store starts with. Empty on purpose: what a reader sees here is the stack's setup, not
 *  this module's opinion — notes files what it is given and invents nothing. A seed added here is a
 *  document every new stack starts with. */
const SEEDS: { title: string; text: string }[] = [];

/** The arguments of every capability in one place: the concrete type each one is called with, the
 *  check that turns the wire's JSON into it, and the whole shape printed when a call does not fit.
 *  `NotesService.handle` reads a call through `Args.<cap>(args)` at the dispatch, so every method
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

  /** An optional whole number: `offset`/`limit` in characters, where anything else means "not given"
   *  rather than a bad argument — a read with a nonsense limit should still read the document. */
  private static count(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
  }

  /** A string used exactly as it arrived. `edit` and `append` work on text, and a snippet that begins
   *  or ends with a space or a newline is still that snippet: replacing three lines with four has to
   *  keep the newline it was handed, which is also why shell.edit does not trim its `old`. Titles and
   *  whole bodies keep going through `string`, which does trim — that has been their contract. */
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
    // The query is a pattern and is compiled as it was sent: trimming it would change what
    // `"beta "` or `"^ foo"` matches. A missing query is refused like any other required argument.
    const query = Args.raw('search', args.query, 'query');

    return { query, tag: Args.givenTag('search', args.tag) };
  }

  static add(args: ToolArgs): Args.Add {
    const title = Args.string('add', args.title, 'title');
    if (title === '') Args.wrong('add', 'notes.add wants a title');

    return {
      title,
      text: args.text === undefined ? undefined : Args.string('add', args.text, 'text'),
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
    if (args.text !== undefined) parsed.text = Args.string('rewrite', args.text, 'text');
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
    return { id: Args.integer('delete', args.id, 'id') };
  }
}

/** The checked arguments of each capability: what a method of `NotesService` takes, never the wire's
 *  `ToolArgs`. `handle` reads the JSON into one of these with `Args.<cap>(args)`. */
export namespace Args {
  export type List = { tag?: string };
  export type Get = { id: number };
  export type Read = { id: number; offset?: number; limit?: number };
  export type Search = { query: string; tag?: string };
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
    replaceAll: boolean;
    expectedRevision?: number;
  };
  export type Append = { id: number; text: string; expectedRevision?: number };
  export type Delete = { id: number };
}

/** UTF-8 bytes of a body — the unit the size bound is in, so `bytes` in a summary and the 256K
 *  limit a write is checked against are the same number. */
function sizeOf(body: string): number {
  return Buffer.byteLength(body, 'utf8');
}

/** How many lines a document has. An empty document has none (not one empty line), and a body ending
 *  in a newline has one more. */
function linesOf(body: string): number {
  return body === '' ? 0 : body.split('\n').length;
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
  const bytes = sizeOf(body);
  if (bytes > MAX_DOC_BYTES)
    throw new Error(`the document is ${bytes} bytes, over the ${MAX_DOC_BYTES} limit`);

  return body;
}

/** The tag a document was stored with. Missing (or not a string) is "no tag": every document
 *  written before tags existed has none, and an old field must not throw a store away. This reads
 *  the store, not a call's argument — `Args.tag` is the one that checks what a caller sent. */
function tagOf(value: unknown): string {
  const stored = (value as Partial<Memo>).tag;
  return typeof stored === 'string' ? stored : '';
}

/** notes: keeps the documents and answers questions about them. */
/** The documents this process holds on a bus with no history node. The old node kept them on an
 *  instance that lived as long as the process; the SDK builds one instance per call, so the fallback
 *  has to live here -- keyed per tenant, so two tenants on one process never read each other's memos.
 *  With a history node this map is never touched: history is the store. */
type LocalNotes = { memos: Memo[]; nextId: number; revisions: Map<number, number> };
const LOCALS = new Map<string, LocalNotes>();

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The stateful store behind the per-invocation Node wrapper. Every invocation reads its own copy
 *  back -- from history, or from the process-local fallback above -- and keeps nothing between calls
 *  except that fallback. */
class NotesService {
  memos: Memo[] = [];
  nextId = 1;
  private readonly memoRevisions = new Map<number, number>();
  private historyInitialized = false;
  private ctx: NodeContext | null = null;
  /** Resolves when the store has been read back, so a capability that arrives while the read is in
   *  flight waits for it instead of answering from an empty store. */
  private restored: Promise<void> | null = null;
  private tenantId = 'default';

  constructor() {
    for (const seed of SEEDS) this.addLocal({ title: seed.title, text: seed.text });
  }

  /** The host builds a context per call; the store keeps the one its work runs under and reads its
   *  documents back once for that call. */
  async activate(ctx: NodeContext): Promise<void> {
    this.ctx = ctx;
    this.tenantId = ctx.tenantId;
    this.restored ??= this.restore();
    await this.restored;
  }

  /** Read the store back: through history when that node answers, from the process-local fallback
   *  when it does not. A history with no `memos` unit yet is an empty store, and the first write lays
   *  the units down (bootstrap); a history that is there and fails a load is an error, because a
   *  store that quietly started empty would look like data loss.
   *
   *  The unit is still called `memos` — renaming the node does not have to rename the data — but the
   *  history node files units under the caller's node name, and the data written before the rename
   *  sits under `memory`. This node cannot read another name's units (that is what keeps one node's
   *  transcript out of another node's reach), so the old store is copied once, by the history node's
   *  own store, with `scripts/migrate-memos-from-memory.mjs` — see docs/deployment.md. */
  private async restore(): Promise<void> {
    if (!(await this.hasHistory())) {
      const local = LOCALS.get(this.tenantId);
      if (local !== undefined) {
        this.memos = local.memos.map((memo) => ({ ...memo }));
        this.nextId = local.nextId;
        this.memoRevisions.clear();
        for (const [memoId, revision] of local.revisions) this.memoRevisions.set(memoId, revision);
      }
      return;
    }

    const loaded = await this.loadUnit(HISTORY_UNIT);
    if (loaded === null) await this.bootstrapHistory();
    else if (this.isLegacyState(loaded.meta)) {
      this.restoreLegacy(loaded.meta);
      await this.bootstrapHistory();
    } else {
      this.restoreIndex(loaded.meta);
      await this.loadMemos();
      this.historyInitialized = true;
    }
  }

  /** Keep the no-history fallback in step with what this call changed. */
  private saveLocal(): void {
    LOCALS.set(this.tenantId, {
      memos: this.memos.map((memo) => ({ ...memo })),
      nextId: this.nextId,
      revisions: new Map(this.memoRevisions),
    });
  }

  /** Reads return document data -- summaries for `list`, places for `search`, an entry for `get`,
   *  text for `read`; writes return confirmation text. This is where the wire's JSON is parsed: the
   *  dispatch reads the arguments of the capability it is calling through `Args.<cap>(args)` into the
   *  concrete `Args.X` type, so the method below takes checked values and never a `ToolArgs`. A call
   *  that does not parse is refused there, with the whole shape of the call in the message. */
  handle(
    cap: string,
    args: ToolArgs,
  ): Summary[] | Result | Entry | TagCount[] | string | Promise<string> {
    if (cap === 'list') return this.list(Args.list(args));
    if (cap === 'get') return this.get(Args.get(args));
    if (cap === 'read') return this.read(Args.read(args));
    if (cap === 'search') return this.search(Args.search(args));
    if (cap === 'tags') return this.tags();
    if (cap === 'add') return this.add(Args.add(args));
    if (cap === 'rewrite') return this.rewrite(Args.rewrite(args));
    if (cap === 'edit') return this.edit(Args.edit(args));
    if (cap === 'append') return this.append(Args.append(args));
    if (cap === 'delete') return this.remove(Args.delete(args));
    throw new Error(`notes only provides ${NAMES.join('/')}/ui (got "${cap}")`);
  }

  /** Newest first — the order the page shows. The documents themselves: what the event carries is
   *  their summaries, and what `list` hands out is the same without the bodies. */
  all(): Memo[] {
    return [...this.memos].sort((a, b) => b.id - a.id);
  }

  /** One document as the list and the search show it: no body, but its size in bytes, its lines and
   *  the revision it is at. */
  summary(memo: Memo): Summary {
    return {
      id: memo.id,
      title: memo.title,
      tag: memo.tag,
      bytes: sizeOf(memo.text),
      lines: linesOf(memo.text),
      at: memo.at,
      revision: this.revisionOf(memo.id),
    };
  }

  /** The documents, newest first, as summaries — one per document, body excluded on purpose (that
   *  is what `get` is for). `tag` keeps the ones filed under exactly that label; it is a label, so
   *  `work` does not reach `work/reports` the way a folder argument used to. */
  list(args: Args.List): Summary[] {
    if (args.tag === undefined) return this.all().map((memo) => this.summary(memo));

    return this.all()
      .filter((memo) => memo.tag === args.tag)
      .map((memo) => this.summary(memo));
  }

  /** The entry, body included, with the revision it is at: what a writer keeps to send back as
   *  `expectedRevision`, and what tells a page whether the copy it holds is still the current one. */
  get(args: Args.Get): Entry {
    const memo = this.find(args.id);
    return { ...memo, revision: this.revisionOf(memo.id) };
  }

  /** The text of one document from a character offset, at most `limit` characters — the file half of
   *  `get`, which is the entry half. */
  read(args: Args.Read): string {
    return chunk(this.find(args.id).text, args.offset, args.limit);
  }

  async add(args: Args.Add): Promise<string> {
    const memo = this.addLocal(args);
    await this.changed('add', memo);
    return `added id=${memo.id} rev=${this.revisionOf(memo.id)}: ${memo.title}`;
  }

  private addLocal(args: Args.Add): Memo {
    const memo: Memo = {
      id: this.nextId,
      title: args.title,
      text: checked(args.text ?? ''),
      tag: args.tag ?? '',
      at: new Date().toISOString(),
    };
    this.nextId += 1;
    this.memos.push(memo);
    return memo;
  }

  /** Only the fields that were sent are touched, so a partial rewrite is a normal rewrite. With
   *  `expectedRevision` it is also a conditional one: a document that moved on since that revision
   *  is a conflict, and the answer says which revision it is at now — the caller reloads, or sends
   *  that number to overwrite on purpose. */
  async rewrite(args: Args.Rewrite): Promise<string> {
    const memo = this.find(args.id);
    this.expect(args.expectedRevision, memo.id);

    if (args.title !== undefined) memo.title = args.title;
    if (args.text !== undefined) memo.text = checked(args.text);
    if (args.tag !== undefined) memo.tag = args.tag;

    memo.at = new Date().toISOString();
    await this.changed('rewrite', memo);
    return `rewrote id=${memo.id} rev=${this.revisionOf(memo.id)}: ${memo.title}`;
  }

  /** edit: literal snippet replacement inside the text — shell.edit's rules, so the two complaints a
   *  model learned there (no such text / not unique) are the complaints it gets here. */
  async edit(args: Args.Edit): Promise<string> {
    const memo = this.find(args.id);
    this.expect(args.expectedRevision, memo.id);
    const old = args.old;
    const replacement = args.new ?? '';
    const hits = memo.text.split(old).length - 1;
    if (hits === 0) throw new Error(`there is no such text in the document id=${memo.id}`);
    if (hits > 1 && !args.replaceAll)
      throw new Error(
        `old appears ${hits} times in the document id=${memo.id}: give more context, or pass replaceAll:true`,
      );

    const index = memo.text.indexOf(old);
    memo.text = checked(
      args.replaceAll
        ? memo.text.split(old).join(replacement)
        : memo.text.slice(0, index) + replacement + memo.text.slice(index + old.length),
    );
    memo.at = new Date().toISOString();
    await this.changed('rewrite', memo);
    return `edited id=${memo.id} rev=${this.revisionOf(memo.id)} (${hits} replacement${hits === 1 ? '' : 's'}): ${memo.title}`;
  }

  /** append: one more line at the end — `>>` for a document. A body that does not end in a newline
   *  gets one first, so appending twice can never glue two entries into the same line. */
  async append(args: Args.Append): Promise<string> {
    const memo = this.find(args.id);
    this.expect(args.expectedRevision, memo.id);
    const line = args.text;

    const separator = memo.text === '' || memo.text.endsWith('\n') ? '' : '\n';
    memo.text = checked(`${memo.text}${separator}${line}`);
    memo.at = new Date().toISOString();
    await this.changed('rewrite', memo);
    return `appended to id=${memo.id} rev=${this.revisionOf(memo.id)} (+${Buffer.byteLength(line)} bytes): ${memo.title}`;
  }

  async remove(args: Args.Delete): Promise<string> {
    const memo = this.find(args.id);
    this.memos = this.memos.filter((m) => m !== memo);
    await this.changed('delete', memo);
    return `deleted id=${memo.id}: ${memo.title}`;
  }

  /** The one place a write becomes durable and public, and where the document's revision moves: in
   *  history mode the unit's own revision (the store counts the writes for us), without history this
   *  process's count of the same thing. Either way every write raises it by one, so a reader holding
   *  revision N can tell whether anything has happened to the document since. */
  private async changed(kind: 'add' | 'rewrite' | 'delete', memo: Memo): Promise<void> {
    if (!(await this.hasHistory())) {
      if (kind === 'delete') this.memoRevisions.delete(memo.id);
      else this.memoRevisions.set(memo.id, this.revisionOf(memo.id) + 1);
      // No history node: the fallback is the store, so the change has to land in it before the
      // caller is told the write went through.
      this.saveLocal();
    } else if (!this.historyInitialized) await this.bootstrapHistory();
    else if (kind === 'delete') {
      const revision = this.memoRevisions.get(memo.id);
      if (revision !== undefined) {
        try {
          await this.ctx!.call('history', 'delete', {
            unitId: memoUnit(memo.id),
            expectedRevision: revision,
          });
          this.memoRevisions.delete(memo.id);
        } catch {
          // A delete history would not take is not fatal, exactly as before: the index written
          // below still drops the document, so nobody reads a memo whose unit is gone.
        }
      }
      await this.saveIndex();
    } else {
      await this.saveMemo(memo);
      if (kind === 'add') await this.saveIndex();
    }
    this.announce();
  }

  /** The revision a document is at, and the number every reader compares against. Unknown is 0:
   *  a document this node has not loaded a revision for cannot be the one a caller is expecting. */
  private revisionOf(memoId: number): number {
    return this.memoRevisions.get(memoId) ?? 0;
  }

  /** "Only if the document is still at this revision." Nothing sent means an unconditional write —
   *  what a model that was simply told to change a document wants — and a number that does not match
   *  is a conflict: the caller is told which revision it found, and nothing is written. Zero is a
   *  revision like any other: a document this process holds but has never written is at 0. */
  private expect(expected: number | undefined, memoId: number): void {
    if (expected === undefined) return;

    const found = this.revisionOf(memoId);
    if (found !== expected)
      throw new Error(
        `conflict: memo id=${memoId} has changed (expected revision ${expected}, found ${found}); ` +
          `reload it, or send expectedRevision=${found} to overwrite`,
      );
  }

  /** The new context does not expose the directory, so a harmless load is the probe: a missing
   *  history node makes the call fail and notes serves from the process-local fallback. A history
   *  that is there and fails a read is data that must not be replaced by an empty store. The bus says
   *  `no such node for user: history` when nothing is registered under that name, and `no node
   *  provides the capability` when a node is there without `load`. */
  private async hasHistory(): Promise<boolean> {
    try {
      await this.ctx!.call('history', 'load', { unitId: '__notes_probe__' });
      return true;
    } catch (error) {
      return !/no node provides|no such node|unknown node|not registered/.test(message(error));
    }
  }

  /** Write each document once, then keep only ids and the allocator in the root unit. Later edits
   *  save one document unit; only add/delete also update the small root index. A document's tag
   *  travels inside the document, never in the index: that is what makes a refiling one save. */
  private async bootstrapHistory(): Promise<void> {
    this.memoRevisions.clear();
    for (const memo of this.memos) await this.saveMemo(memo);
    await this.saveIndex();
    this.historyInitialized = true;
  }

  private async saveMemo(memo: Memo): Promise<void> {
    this.memoRevisions.set(memo.id, await this.saveUnit(memoUnit(memo.id), memo));
  }

  private async saveIndex(): Promise<void> {
    const index: NotesIndex = { ids: this.memos.map((memo) => memo.id), nextId: this.nextId };
    await this.saveUnit(HISTORY_UNIT, index);
  }

  /** Write one unit and answer with the revision it is now at. A store that will not take the write
   *  is an error, not a silence: a document the page believes was saved would otherwise be one a
   *  restart loses. */
  private async saveUnit(unitId: string, meta: unknown): Promise<number> {
    try {
      const saved = await this.ctx!.call<SavedHistory>('history', 'save', { unitId, meta });
      return saved.unit.revision;
    } catch (error) {
      throw new Error(`notes could not save ${unitId}: ${message(error)}`);
    }
  }

  private async loadUnit(unitId: string): Promise<HistoryUnit | null> {
    try {
      const loaded = await this.ctx!.call<LoadedHistory>('history', 'load', { unitId });
      return loaded.unit;
    } catch (error) {
      throw new Error(`notes could not load history: ${message(error)}`);
    }
  }

  private async loadMemos(): Promise<void> {
    const memos: Memo[] = [];
    for (const id of this.memos.map((memo) => memo.id)) {
      const loaded = await this.loadUnit(memoUnit(id));
      if (loaded === null) throw new Error(`notes history is missing memo id=${id}`);
      const memo = this.validMemo(loaded.meta);
      if (memo.id !== id) throw new Error(`notes history memo id mismatch for id=${id}`);
      memos.push(memo);
      this.memoRevisions.set(id, loaded.revision);
    }
    this.memos = memos;
  }

  private restoreIndex(value: unknown): void {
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
    this.memos = index.ids.map((id) => ({ id, title: '', text: '', tag: '', at: '' }));
    this.nextId = index.nextId!;
  }

  private isLegacyState(value: unknown): value is LegacyNotesState {
    return (
      typeof value === 'object' &&
      value !== null &&
      Array.isArray((value as LegacyNotesState).memos)
    );
  }

  private restoreLegacy(state: LegacyNotesState): void {
    if (!Number.isSafeInteger(state.nextId) || state.nextId < 1) {
      throw new Error('invalid legacy notes history');
    }
    const memos = state.memos.map((memo) => this.validMemo(memo));
    if (memos.some((memo) => memo.id >= state.nextId)) {
      throw new Error('invalid next id in legacy notes history');
    }
    this.memos = memos;
    this.nextId = state.nextId;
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

  /** Tell the bus the list changed, under this node's own id as the topic. The event carries the
   *  summaries — the page treats it as a doorbell and asks again, and a body belongs to `get`,
   *  not to every open listener. The topic is the node's name, so the old `memory` topic is not
   *  kept: the bus keys an event by (publishing node, topic), and publishing under a name this node
   *  no longer has would need a second registration at `memory` — a node that answers where it is
   *  not served. A subscriber left on `memory` has to follow the rename to `notes`. */
  announce(): void {
    this.ctx!.publish(
      NODE_ID,
      this.all().map((memo) => this.summary(memo)),
    );
  }

  /** Where a query appears: one entry per document that has it, with the places. `tag` narrows it
   *  the way `list` does (exactly that label), and the text is what is searched — not the title,
   *  not the tag.
   *
   *  An empty query is "everything" — which is what the search box sends while it is empty — and
   *  every document in scope comes back as its own summary with no matches: there is nothing to
   *  truncate. The query is an [RE2](https://github.com/google/re2)-syntax regular expression
   *  (`re2js`), matched case-insensitively with `^`/`$` at line boundaries — a pattern, not a
   *  literal string (`a.b` is any character between `a` and `b`), and a pattern RE2 cannot compile
   *  (an unbalanced group, a backreference, lookaround) is refused, with RE2's own reason, rather
   *  than searched as text. The pattern is compiled exactly as it was sent: not trimmed, so
   *  `"beta "` is a match on `beta` and a space. What comes back is the document's own text. */
  search(args: Args.Search): Result {
    const scope = args.tag;
    const scoped = this.all().filter((memo) => scope === undefined || memo.tag === scope);

    if (args.query === '') {
      const hits: Hit[] = scoped.map((memo) => ({
        ...this.summary(memo),
        matchCount: 0,
        matches: [],
      }));
      return { docs: hits.length, hits };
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

    return { docs: hits.length, hits };
  }

  /** Every place one pattern appears in one document, of which MATCHES_PER_DOC are kept — the total
   *  in `matchCount`, so a cut-off answer still says how many there were. A match that consumed
   *  nothing (`a*` over text with no `a`, `^`) is not a place: it would put a hit at every position
   *  in the document and say nothing about where the pattern is. */
  private hits(memo: Memo, pattern: RE2JS): Hit {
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

    return { ...this.summary(memo), matchCount: count, matches };
  }

  /** Every tag in use, alphabetical, with how many documents carry it — `''` (no tag) included when
   *  there are untagged documents. Nothing is stored for a tag: it exists because a document has
   *  it. The counts are exact — one document has one tag, and a tag is a label, not a path, so
   *  nothing counts into anything. */
  tags(): TagCount[] {
    const counts = new Map<string, number>();
    for (const memo of this.all()) counts.set(memo.tag, (counts.get(memo.tag) ?? 0) + 1);

    return [...counts]
      .map(([tag, count]) => ({ tag, count }))
      .sort((left, right) => left.tag.localeCompare(right.tag));
  }

  find(want: number): Memo {
    const memo = this.memos.find((m) => m.id === want);
    if (memo === undefined) throw new Error(`no memo with id=${want}`);

    return memo;
  }
}

/** Drop one tenant's process-local store. A bus with a history node never uses that store, and a
 *  test that wants a clean one starts a tenant of its own and drops it the same way. */
export function forgetLocalNotes(tenant: string): void {
  LOCALS.delete(tenant);
}

/** A per-invocation Node: the host makes one instance per call, hands it the context and disposes it
 *  afterwards. Every capability reads the store back through the service first, so an instance that
 *  lives for one call behaves like the node that used to live for the process. */
export class NotesNode extends Node {
  readonly handlers: NodeHandlers;

  constructor(ctx: NodeContext) {
    super(ctx);
    const service = new NotesService();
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
          await service.activate(this.ctx);
          return await service.handle(cap, args);
        },
      ]),
    ) as NodeHandlers;
  }
}

export default NotesNode;
