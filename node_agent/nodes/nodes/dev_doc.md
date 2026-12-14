# Using and writing a node

A node is a named participant on the bus that declares a few capabilities and answers them. Everything
else — the agent, other nodes, a browser page — reaches it only by calling `node_id.capability` over
the bus. Nothing imports it, so a node can be added, replaced or implemented in another language
without a single change to the agent.

There are two halves to this document. The first is how to *use* this node: its page, and the
capabilities it answers. The rest is the practical guide to *writing* one — the contract, where the
files go, how to run and test it, and how to publish it. The `nodes` node serves this file through its
`read-dev-doc` capability, so the page's **Doc** tab shows exactly what you are reading, and an agent
can read it without a checkout.

1. [Using this node](#1-using-this-node)
2. [The node contract](#2-the-node-contract)
3. [A minimal node](#3-a-minimal-node)
4. [Where the files go](#4-where-the-files-go)
5. [The page](#5-the-page)
6. [Calling other nodes, and events](#6-calling-other-nodes-and-events)
7. [Persistence: history in the cloud, the disk at the edge](#7-persistence-history-in-the-cloud-the-disk-at-the-edge)
8. [Running it](#8-running-it)
9. [Testing it](#9-testing-it)
10. [Publishing it](#10-publishing-it)
11. [Checklist](#11-checklist)

---

## 1. Using this node

`nodes` keeps node *projects* in history, and starts the ones you ask it to. It has no host filesystem
and no `exec`: everything it reads and writes is a history unit, and everything it starts is a project
it materialised itself.

The page is one HTML document with three tabs:

| tab | what it is |
| --- | --- |
| **Doc** | this guide, rendered from `read-dev-doc`. The page opens here. |
| **Nodes** | one card per project: its entry file, its process status (`running`, `exited`, `failed`, `killed`, `timeout`, `stopped`), and its Start / Stop / Publish buttons. |
| **Files** | the history browser: the tree, the editor, the markdown preview, and Save. |

The open tab lives in the address bar — `#doc`, `#nodes`, `#files` — so a reload comes back to it and a
link can point at one tab; a missing or unknown hash is Doc.

Every capability, as the bus dispatches it (a project is a directory in history, `<node>/<file>` or
`<node>/src/<file>`):

| capability | args | answer |
| --- | --- | --- |
| `nodes.read` | `{path, offset?, limit?}` | the file as text, with a marker when it was cut |
| `nodes.write` | `{path, content}` | `wrote <path> (n bytes, m lines)` |
| `nodes.edit` | `{path, old, new, replaceAll?}` | `edited <path> (n replacements)`; refuses text that is not there, or is ambiguous |
| `nodes.delete` | `{path}` | `deleted <path>`, or how many files a directory took with it |
| `nodes.list` | `{path?}` | one line per entry: `d <dir>/` or `f <file>  <bytes>` |
| `nodes.glob` | `{pattern, path?}` | the matching paths, one per line |
| `nodes.grep` | `{pattern, path?, glob?}` | `<path>:<line>: <text>` per match |
| `nodes.files-tree` | `{path?}` | JSON entries for the page's tree |
| `nodes.files-read` | `{path}` | JSON preview: `{ok, kind: text\|image, …}`, or a refusal |
| `nodes.files-write` | `{path, content, expectedRevision?}` | JSON with the new revision; a stale revision is refused |
| `nodes.run-node` | `{path, args?, name?, yield_ms?, timeout_ms?, max_output?}` | the session line and the first output, or the exit line |
| `nodes.list-nodes` | `{}` | JSON: `[{node_name, status, entry}]`, running first |
| `nodes.kill-node` | `{name?, session_id?, signal?}` | which process was stopped |
| `nodes.publish` | `{node, version?, overwrite?}` | JSON: what the store answered, plus `files` and the `publisher` it filed the node under |
| `nodes.read-dev-doc` | `{}` | this document |
| `nodes.ui` | `{}` | the page above |

So a model (or a shell) develops a node the same way a person does in the page:

```console
nodes.write {"path":"hello/package.json", "content":"…"}
nodes.write {"path":"hello/src/index.ts", "content":"…"}
nodes.run-node {"path":"hello/src/index.ts", "name":"hello", "yield_ms":200}
nodes.list-nodes {}
nodes.publish {"node":"hello"}
```

A project is `README.md`, `package.json` and `src/` — source only, never `dist/` (section 4).

### Which identity a node joins with

The bus has two kinds of registration and they are not interchangeable (`node_agent/bus/src/bus.ts`):

| | joins with | lives in | who reaches it |
| --- | --- | --- | --- |
| **shared** | the bus's own token | `envelopeNodes`, `scope: "shared"` | a user space only after the runtime's control connection `connect`s the name into it |
| **private** | `<tenant>.<HMAC-SHA256(busToken, "private-node:" + tenant)>` | `privateNodes[tenant]`, `scope: "private"` | that tenant, with no control-plane call; nobody else; it goes with the space |

`run-node` starts the project as **the calling user's own node**: the child gets a credential minted
for the tenant the call was served for (not the credential `nodes` itself was started with, which would
be a second registration of *its* identity), plus `NODE_AGENT_TENANT` so its own outbound calls stay in
that space. The session line says so. A **published** node is the other half: the runtime downloads the
package and starts it with the bus token, then connects it to the user's table — which is why a
published node is reachable from every tool and a development run is not. `nodes.publish` answers with
the `publisher` the store recorded (the name in front of the dot of the caller's credential), so a
publish is never mistaken for a local run.

A name is one identity or the other, never both. While a development run holds `hello` privately, the
runtime cannot register the published `hello` as shared (`the name is already taken by a private
node`): stop the run (`nodes.kill-node`) before connecting the published version.

## 2. The node contract

A node is a subclass of `Node` from the **`node-agent-sdk`** package, and everything else about it is
in its `package.json`:

| piece | what it is |
| --- | --- |
| `package.json#node` | the manifest: `id`, `desc`, `entry`, `caps`, `icon`. This one block *is* the identity — `node.id` is the bus name, and the package id the store publishes, with no second field to drift from it |
| `class X extends Node` | `constructor(ctx: NodeContext)`, a `handlers` map from capability name to `(args) => value`, and an optional `dispose()` |
| the default export | the runtime imports the module `node.entry` names and takes its default export as that class |

The bus prefixes each capability with the node id: a package whose `node.id` is `hello` serving `greet`
answers at `hello.greet`. Capability names are lower case (`^[a-z][a-z0-9_-]*$`); this repository
spells them with hyphens, never dots — a dot in a capability would read as one more level in an
address.

Five rules matter more than they look:

- **The runtime owns the host.** A package does not build a `NodeHost`, dial a bus, or read the bus
  address itself. `servePackage()` / `node-agent-sdk <dir>` do that, and a test can host the same
  class with a fake `BusSession`.
- **One instance per invocation.** The host makes a node, calls one handler, and calls `dispose()` in a
  `finally`. Request state belongs on the instance or in `this.ctx`, never in a module-level variable;
  anything that must outlive the call goes to history (section 7) or to a tenant-level service.
- **Every request should be as stateless as possible.** One instance, one call: do not keep what a
  later call needs in a module variable, a field, or a socket. What must survive the call goes where
  the user's data lives — history in the cloud, the disk at the edge (section 7).
- **`ctx` is the only door in and out.** `ctx.call`, `ctx.publish`, `ctx.fetch`, `ctx.deadline`,
  `ctx.signal`, `ctx.tenantId`, `ctx.from`. There is no `this.id`, no `this.call`, and no host
  directory to fall back on.
- **A node package depends on the SDK, never the other way around**, and never on a sibling node
  package: if it needs something from another node, it calls it.

## 3. A minimal node

```ts
// src/index.ts
import { readFileSync } from 'node:fs';
import { Node, type NodeHandlers, type ToolArgs } from 'node-agent-sdk';

const PAGE = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');

export class HelloNode extends Node {
  readonly handlers: NodeHandlers = {
    greet: (args: ToolArgs) => {
      const name = String(args.name ?? '').trim();
      if (name === '') throw new Error('greet wants a name');
      return `hello, ${name}`;
    },
    // The page carries `__NODE__` where its own name goes; `handle` fills it in for this package.
    ui: () => PAGE.replace('__NODE__', () => 'hello'),
  };
}

export default HelloNode;
```

Notes that matter in practice:

- **Return text.** The caller (the agent, a page) renders what a handler returns. A structured answer
  is fine too — it is sent as-is — but a string is the shape every existing node uses and every caller
  knows how to show.
- **Refusals are one line.** Throw an `Error`; the host turns it into `{ ok: false, error }` and the
  agent prints it. A stack trace across the bus is noise; say what was wrong with the arguments.
- **Validate as if the caller is foreign**, because it is: check types, trim, reject empty names, cap
  sizes. The schema is documentation, not enforcement.
- **`ui` is a capability like any other**: it is how a page is fetched, and it is offered to the model
  as a tool too. Its `node.caps.ui` entry carries the schema; `node.icon` carries the picture.

## 4. Where the files go

The same node has two shapes, and they are not the same depth.

**In this repo, a package** — anything TypeScript needs:

```
external/node-agent-nodes/
  package.json        name, version, publisher, type, scripts, deps, and the `node` block
  tsconfig.json       extends the workspace base config
  src/index.ts        the Node subclass (above); its default export is what the runtime loads
  src/serve.ts        optional: `servePackages([directory])`, for a launcher that knows only a file
  src/ui.html         the page, if it has one
  src/icon.svg        the tab icon, if it has a page
  scripts/copy-assets.mjs  copies the page and the icon into dist/ after tsc
  test/index.test.ts  the tests (node --test)
  dev_doc.md          this guide — served, and packed on publish
```

**In `nodes`, a project** (history, one unit per file) — **at most two directory levels**: `<node>/<file>`
or `<node>/src/<file>`. `src` is the only subdirectory name there is; `test/`, `dist/`, `python/` and
anything deeper are refused by the filesystem itself:

```
hello/package.json     the `node` block and the deps (no lock file: history is the only copy)
hello/src/index.ts     the Node subclass
hello/src/ui.html      the page
hello/src/icon.svg     the tab icon
```

```console
nodes.write {"path":"hello/src/index.ts",  "content":"…"}   ok
nodes.write {"path":"hello/test/x.test.ts", "content":"…"}  refused: the only subdirectory is src
nodes.write {"path":"hello/src/lib/util.ts","content":"…"} refused: at most two directory levels
```

The limit is deliberate. A project in history is written one file at a time by a model, and a flat
`node[/src]/file` shape is what keeps a path unambiguous. It also fixes what `run-node` means:
`run-node {"path":"hello/src/index.ts"}` reads `hello` as the project and `src/index.ts` as the entry,
and starts it as it is (Node strips the types). Tests and `npm run build` therefore live in the
checkout (section 9), not in the project — except when publishing, which builds a temporary copy of it.

The `node` block in `package.json` is the manifest the SDK validates and the store publishes, so it
must agree with the code:

```json
{
  "name": "node-agent-hello",
  "version": "0.1.0",
  "type": "module",
  "publisher": "node-agent",
  "exports": { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } },
  "files": ["dist", "src/ui.html", "src/icon.svg", "dev_doc.md"],
  "scripts": { "build": "tsc -p tsconfig.json", "start": "node-agent-sdk ." },
  "dependencies": { "node-agent-sdk": "file:../../node_agent_sdk/typescript" },
  "node": {
    "id": "hello",
    "desc": "Say hello to a name",
    "entry": "dist/index.js",
    "icon": "src/icon.svg",
    "caps": { "greet": { "type": "object" }, "ui": { "type": "object" } }
  }
}
```

- `node.id` is what callers type before the dot; `node.entry` is the module the runtime imports, and
  its default export must be the class; `node.caps` maps every capability to its argument JSON Schema
  (an object with a `type`), because that is what the directory shows a model.
- `node.icon` is an SVG path inside the package (or the SVG / a data URL itself). A publish inlines it,
  so the archive carries the picture rather than a path only your machine can resolve.
- `bin` is optional. An executable node keeps one, and then `node.entry` has to be one of its targets —
  a published node cannot silently name a different file.
- `version` must be semver (`1.2.3`); the SDK refuses anything else before the store ever sees it.
- `dist/` is build output: a `nodes` project does not store it, `run-node` runs the source, and
  `nodes.publish` builds a temporary copy before packing it.

## 5. The page

A page is one complete HTML document returned by the `ui` capability. It is embedded in the webui's
shell (an iframe at `/panel/<node>`), and the only API it needs is the shell's proxy:

```html
<script>
  // index.ts fills __NODE__ with this node's id when it hands the page out. Opened directly at
  // /panel/hello, the id is the path segment instead.
  const INJECTED = "__NODE__";
  const NODE = INJECTED.startsWith('__') ? location.pathname.split('/')[2] || 'hello' : INJECTED;

  async function call(cap, args) {
    const res = await fetch('/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: `${NODE}.${cap}`, args }),
    });
    const body = await res.json();   // { ok: true, value } | { ok: false, error }
    if (!body.ok) throw new Error(body.error);
    return body.value;
  }
</script>
```

- Never hard-code the node id in the page: the same code runs under whatever name a deployment gave
  it. Fill `__NODE__` in the `ui` handler, exactly as the example does.
- The page talks to **`/call`**, whoever forwards it. It does not know the bus URL, the token, or which
  node hosts it.
- `node.icon` is the SVG the shell draws in the tab strip; keep it a few hundred bytes.
- A page with more than one view puts it in the address bar (`#doc`, `#files`, …), so a reload comes
  back to the tab that was open. That is what this package's page does.

## 6. Calling other nodes, and events

From inside a handler:

```ts
const rows = await this.ctx.call<{ units: { unitId: string }[] }>('history', 'list', {});
this.ctx.publish('progress', { done: 3 });
const res = await this.ctx.fetch('https://example.com/data.json');
```

- `ctx.call(node, cap, args)` takes the two halves of the address, resolves **the value**, and throws
  when the other node refused or the deadline passed. There is no `{ ok }` to unwrap: a failure is
  this call's failure. The host adds `from` and a deadline, so the callee knows who asked and for how
  long.
- `ctx.publish(topic, value)` is fire-and-forget: nobody answers, and nobody is told if there was no
  listener. In this SDK events go *out* only; a node that needs to react to another node calls it.
- `ctx.fetch` is the host's `fetch`, so a test can replace it and a deployment can put a proxy in
  front of it.
- `ctx.deadline` and `ctx.signal` say how long the invocation may still run: check the deadline before
  a long loop, and pass `ctx.signal` down to anything that can be aborted.

## 7. Persistence: history in the cloud, the disk at the edge

**A node must not keep anything it wants to keep in its process.** A process is replaced — a restart, a
redeploy, a container recreated — and whatever it held only in the Node instance is gone with it. Every
request should be as stateless as possible, so anything that has to outlive the call is written down
before the handler returns. *Where* it is written depends on where the node runs:

- **In the cloud** (a container, a deployed node — anything the user does not own) the only durable
  store is the **`history` node**. A working directory and `os.tmpdir()` are not storage: a container
  starts from its image next time, and `run-node` materialises a project into a throwaway directory and
  deletes it when the process ends. `dist/` is code, not storage.
- **At the edge** (the user's own computer or phone — a node the local assistant runs) the **disk** is
  the right store. It belongs to that person, outlives the process, and is theirs to back up or delete.
  The node writes under a data directory of its own (never inside its own package files) and treats
  history as unavailable: there is no server to hold the units.

The rule of thumb is one line: **durable state lives where the user's data lives** — history for a cloud
node, its own directory on disk for an edge node — and everything else stays in memory.

In the cloud, the one durable API is the **`history` node**, a system-level storage service on the
bus. Where it keeps the units — a SQLite file on this machine or a history server holding a whole
fleet — is the deployment's decision and none of the node's business: the calls and the answers are
the same either way, so a node never learns which backend it is talking to.

A unit is scoped to `(user, calling node, unitId)`, and the caller names only the last one: the history
node takes the user from the process it runs in, and the node name from who called. One node cannot
read another's units (or another person's), so a node's unit ids only have to be unique among its own.

| capability | args | answers |
| --- | --- | --- |
| `history.load` | `{unitId}` | `{unit: {revision, meta, createdAt, updatedAt}}`, or `{unit: null}` |
| `history.save` | `{unitId, meta, expectedRevision?}` | `{unit: {...}}` — the new revision |
| `history.delete` | `{unitId, expectedRevision}` | `"persistent unit deleted"` |
| `history.list` | `{}` | `{units: [{unitId, revision, createdAt, updatedAt}]}` — ids only, never the values |

`meta` is any JSON value; `unitId` is any name the owner chooses (dots and slashes included, as long as
it is a string). The revision is the safety belt:

- `save` **without** `expectedRevision` creates the unit or replaces what it holds;
- `save` **with** it updates exactly that revision — a unit that has moved on is refused, so two
  writers cannot silently overwrite each other;
- `delete` always names a revision, so nothing is dropped without having been read first.

```ts
// A unit that must outlive the process: read the revision, write it back with that revision.
const STATE = 'state/counter';

async function bump(ctx: NodeContext): Promise<number> {
  const before = await ctx.call<{ unit: { meta: { n?: number }; revision: number } | null }>(
    'history', 'load', { unitId: STATE },
  );
  const n = (before.unit?.meta.n ?? 0) + 1;

  const args: ToolArgs = { unitId: STATE, meta: { n } };
  if (before.unit !== null) args.expectedRevision = before.unit.revision;
  await ctx.call('history', 'save', args);
  return n;
}
```

Patterns that hold up:

- **One unit per thing**, not one blob for everything: this package's virtual filesystem does exactly
  that — `unitId` is `files/<path>` and `meta` is `{ content }` — so a save touches one file's bytes
  instead of rewriting the project.
- **Load at join, save at every mutation.** A process that comes back must be able to rebuild what it
  had; the `nodes` node restores the processes it had started from a single `state/runs` unit.
- **Keep what a user would miss in history, and only caches in memory.** A timer, a counter, a draft, a
  list of installed things: history. A parsed page, an open socket, a directory listing: memory.
- **Treat a conflict as "re-read and try again"**, not as a bug: it means someone else wrote first.

## 8. Running it

The runtime is the SDK's, not the package's. One command starts one package — or several, each with its
own connection:

```console
$ node-agent-sdk .                        # this package, on NODE_AGENT_BUS_URL / NODE_AGENT_TOKEN
$ npx node-agent-sdk ../hello              # any package directory
$ NODE_AGENT_BUS_URL=ws://127.0.0.1:8788 NODE_AGENT_TOKEN=demo-token node-agent-sdk ../hello
```

The environment says the same things a command line would: `NODE_AGENT_BUS_URL`, `NODE_AGENT_TOKEN`,
`NODE_AGENT_TENANT`, `NODE_AGENT_TRANSPORT` (`legacy`, or `websocket` for the SDK's own wire).

`servePackage(directory, options)` is the same runtime as a function, and `options.id` registers the
package under another name — one package can then serve as `provider` and `local_provider` on one bus.
A package that ships its own entry (this one does, because the python launcher only knows a built
file) is three lines:

```ts
// src/serve.ts
import { fileURLToPath } from 'node:url';
import { servePackages } from 'node-agent-sdk';

const hosts = await servePackages([fileURLToPath(new URL('..', import.meta.url))]);
for (const host of hosts) console.log(`${host.manifest.name}: joined`);
```

Either way the node joins, registers its manifest, and answers calls; `SIGINT` / `SIGTERM` (or closing
stdin) stops it and unregisters. A package never dials the bus itself, which is why none of this lives
in `src/index.ts`.

## 9. Testing it

A test that uses a real bus is the only kind that catches a wrong address or a schema the caller cannot
use. The SDK host makes that cheap: give it the package's manifest and class, and drive it through a
`LegacyBusSession` or a test double of `BusSession`.

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { LegacyBusSession, NodeHost, nodeManifestOfPackage } from 'node-agent-sdk';
import { Bus } from 'node-agent-bus';
import HelloNode from '../src/index.ts';

test('hello.greet answers over the bus', async () => {
  const bus = await new Bus('test-token').listen(0);
  const host = new NodeHost({
    definition: { manifest: nodeManifestOfPackage(fileURLToPath(new URL('..', import.meta.url))), Node: HelloNode },
    bus: new LegacyBusSession({ tenantId: 'test' }),
  });
  await host.start(`ws://127.0.0.1:${bus.port}`, 'test-token');
  try {
    const caller = await new Node('caller', []).join(`ws://127.0.0.1:${bus.port}`, 'test-token');
    assert.deepEqual(await caller.call('hello.greet', { name: 'ada' }), { ok: true, value: 'hello, ada' });
    assert.equal((await caller.call('hello.greet', {})).ok, false, 'a missing name is refused');
  } finally {
    await host.stop();
    await bus.close();
  }
});
```

`node --test test/*.test.ts` runs it (Node 23+ strips the types; no build needed). The test lives in the
package `test/` directory — a `nodes` project cannot hold it, because `test/` is a third path segment
and only `src` is allowed there. Keep the manifest assertions in a test too — that `package.json`'s
`node.caps` names exactly the handlers the class exports, and that `read-dev-doc` / `ui` still answer —
because the manifest is what the model reads, and a capability with no schema is a capability nobody
knows how to call.

## 10. Publishing it

Packing is the SDK's job (`packLocalPackage`, `writeArchive`), and publishing is the store's. A node
never writes a tar itself: the store's reader accepts exactly the format `writeArchive` writes —
ustar, regular files only, sorted paths, gzipped — and a second writer would be a second format to get
wrong.

- **From the `nodes` page or capability**: `nodes.publish { node: "hello" }` materialises the project
  into a temporary copy, runs `npm install` when there are dependencies, then `npm run build`, then
  `packLocalPackage({ directory })` — and sends `{ manifest, archive, overwrite }` to the store node on
  the bus. `version` overrides the package's own version for that one publish.
- **From a checkout**: `shell.publish { dir }` packs a directory already on this machine with the same
  SDK call; there is no build in between, so build it first.
- **From your own script**: import the packer and hand the bytes to the store node yourself.

```ts
import { packLocalPackage } from 'node-agent-sdk';

const packed = packLocalPackage({ directory });   // { manifest, archive: Uint8Array, files }
await ctx.call('store', 'publish', {
  manifest: packed.manifest,
  archive: Buffer.from(packed.archive).toString('base64'),
});
```

What travels: everything under `dist/`, plus `package.json` (with the icon inlined), `README.md`,
`LICENSE`, `LICENSE.md` and `dev_doc.md` when the package has them. Nothing else — `node_modules` is a
machine's opinion about a package, not the package, and `src/` is build input. Anything the node reads
at run time must therefore be inside `dist/` or one of those root files; a page that is not copied into
`dist/` is a 404 at the node's `/panel/<node>`.

The manifest that travels is the wire shape, not the bus one: `{ name, version, desc, caps: [names],
entry?, package?, keywords? }`. `packLocalPackage` refuses a package whose `node.entry` is not in the
archive — which is what "build the package first" means.

## 11. Checklist

- [ ] `package.json` has `publisher`, a semver `version`, and a `node` block with `id`, `desc`, `entry`,
      `caps` (one JSON Schema each) and `icon`; `entry` is a module whose default export is the class.
- [ ] The class extends `Node`, takes `ctx`, and every handler validates its arguments, answers text,
      and refuses with one-line errors.
- [ ] Unknown capabilities are refused by name instead of answering `undefined`.
- [ ] Nothing request-scoped lives in a module-level variable; `dispose()` is used for anything that
      must not outlive the invocation.
- [ ] The runtime starts it (`node-agent-sdk <dir>`); no package dials a bus by itself.
- [ ] A page, if any: `__NODE__` filled in, calls `/call`, talks to no other address, and puts its tabs
      in the address bar.
- [ ] Every path in a `nodes` project is `<node>/<file>` or `<node>/src/<file>` — two levels, with
      `src` the only subdirectory.
- [ ] Dependencies are the SDK only; no sibling node package is imported.
- [ ] Durable state lives where the user's data lives: `history.save` / `history.load` for a cloud node,
      its own directory on disk for an edge node; nothing request-scoped survives the handler.
- [ ] Tests host the package with `NodeHost` on a real bus and assert both an answer and a refusal,
      plus that `node.caps` names exactly the handlers.
- [ ] `npm run build` passes and `dist/` contains the page and the icon.
- [ ] The package is published with `packLocalPackage` (or `nodes.publish` / `shell.publish`), never by
      hand-rolled archive code.
