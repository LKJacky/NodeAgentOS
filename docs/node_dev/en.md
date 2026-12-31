# Using and writing a node

A node is a named participant on the bus that declares a few capabilities and answers them. Everything
else — the agent, other nodes, a browser page — reaches it only by calling `node_id.capability` over
the bus. Nothing imports it, so a node can be added, replaced or implemented in another language
without a single change to the agent.

There are two halves to this document. The first is how to *use* this node: its page, and the
capabilities it answers. The rest is the practical guide to *writing* one — the contract, where the
files go, how to build a DivKit page, where state lives, and how to run and test it. The `nodes` node
serves this file through its `read-dev-doc` capability, so the page's **Doc** tab shows exactly what
you are reading, and an agent can read it without a checkout.

- [Using and writing a node](#using-and-writing-a-node)
  - [1. Using this node](#1-using-this-node)
  - [2. The node contract](#2-the-node-contract)
  - [3. A minimal DivKit node](#3-a-minimal-divkit-node)
  - [4. Where the files go](#4-where-the-files-go)
  - [5. The page: DivKit and its words](#5-the-page-divkit-and-its-words)
    - [Return a DivKit envelope](#return-a-divkit-envelope)
    - [A React page, or any browser bundle](#a-react-page-or-any-browser-bundle)
    - [Actions and variables](#actions-and-variables)
    - [Words and labels](#words-and-labels)
  - [6. Calling other nodes, events and bindings](#6-calling-other-nodes-events-and-bindings)
    - [Bindings: one object per tenant](#bindings-one-object-per-tenant)
  - [7. Persistence: history in the cloud, the disk at the edge](#7-persistence-history-in-the-cloud-the-disk-at-the-edge)
  - [8. Running it](#8-running-it)
  - [9. Testing it](#9-testing-it)
  - [10. Checklist](#10-checklist)

---

## 1. Using this node

`nodes` keeps node *projects* in history, and starts the ones you ask it to. It has no host filesystem
and no `exec`: everything it reads and writes is a history unit, and everything it starts is a project
it materialised itself.

The page is a DivKit card with four tabs:

| tab | what it is |
| --- | --- |
| **Home** | one central input — prompt **I want** / **我 想要** — that sends a localized, detailed prompt (what `nodes` is, its environment, and all its capability interfaces) plus the request to `agent.chat_no_wait`. It opens here. |
| **Nodes** | one card per project: its entry file, its process status (`running`, `exited`, `failed`, `killed`, `timeout`, `stopped`), and its Start / Stop buttons. |
| **Files** | the history browser: the tree, the editor, and Save. |
| **Doc** | this guide, rendered from `read-dev-doc`. |

Each tab is a custom action back to `nodes.ui`; no page state is kept outside the node.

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
| `nodes.run-node` | `{path, args?, name?, yield_ms?, timeout_ms?, max_output?}` | the session line and the first output, or the exit line; the project is started through the SDK in a permission sandbox limited to the throwaway project directory |
| `nodes.list-nodes` | `{}` | JSON: `[{node_name, status, entry}]`, running first |
| `nodes.restore` | `{}` | reconcile the run registry and relaunch project nodes that were running before a restart; the runtime calls it after a stack starts |
| `nodes.kill-node` | `{name?, session_id?, signal?}` | which process was stopped |
| `nodes.read-dev-doc` | `{language?}` | this document; `zh-CN` returns the Chinese guide |
| `nodes.ui` | `{tab?, action?, …}` | the DivKit page above; actions come back here |

So a model (or a shell) develops a node the same way a person does in the page:

```console
nodes.write {"path":"hello/package.json", "content":"…"}
nodes.write {"path":"hello/src/index.ts", "content":"…"}
nodes.write {"path":"hello/src/ui.ts", "content":"…"}
nodes.run-node {"path":"hello/src/index.ts", "name":"hello", "yield_ms":200}
nodes.list-nodes {}
```

## 2. The node contract

A node is a subclass of `Node` from the **`@node-agent/sdk`** package, and everything else about it is
in its `package.json`:

| piece | what it is |
| --- | --- |
| `package.json#node` | the manifest: `id`, `desc`, `entry`, `caps`, `icon`, plus optional `bindings` and `i18n`. This one block *is* the identity — `node.id` is the bus name and the package id, with no second `packageId` field to drift from it |
| `class X extends Node` | `constructor(ctx: NodeContext)`, a `handlers` map from capability name to `(args) => value`, an optional `dispose()`, and an optional `onEvent(topic, value, from)` |
| the default export | the runtime imports the module `node.entry` names and takes its default export as that class |

The bus prefixes each capability with the node id: a package whose `node.id` is `hello` serving `greet`
answers at `hello.greet`. Capability names are lower case (`^[a-z][a-z0-9_-]*$`); this repository
spells them with hyphens, never dots — a dot in a capability would read as one more level in an
address.

Five rules matter more than they look:

- **The runtime owns the host.** A package does not build a `NodeHost`, dial a bus, or read the bus
  address itself. `servePackage()` / `node-agent-sdk <dir>` do that, and a test can host the same
  class through `NodeHost` with a fake `BusSession` or a real `WebSocketBusSession`.
- **One instance per invocation.** The host makes a node, calls one handler, and calls `dispose()` in a
  `finally`. Request state belongs on the instance or in `this.ctx`, never in a module-level variable.
  An event handler gets its own fresh instance too.
- **Long-lived state is explicit.** A node that needs one object per tenant between invocations
  declares a key in `node.bindings` and keeps it with `ctx.bind(key, create)`; durable values go to
  `ctx.unit(...)` (section 7). Everything else stays in the invocation.
- **`ctx` is the only door in and out.** It carries `tenantId`, `from`, `nodeId`, `nodeAgentHome`,
  `home`, `deadline`, `signal`, `call`, `publish`, `fetch`, `unit`, `bind` / `unbind`,
  `listNodes`, `listCapabilities`, `subscribe` / `unsubscribe`, and `createSubNode` / `destroySubNode`
  (some are optional on a hand-built test context; a `NodeHost` context carries them). There is no
  `this.id`, no `this.call`, and no ambient process directory to fall back on.
- **A node package depends on `@node-agent/sdk`, never the other way around**, and never on a sibling
  node package: if it needs something from another node, it calls it.

## 3. A minimal DivKit node

```ts
// src/index.ts
import { Node, pageLanguage, type NodeHandlers, type ToolArgs } from '@node-agent/sdk';

const plain = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/@\{/g, '\\@{');

export class HelloNode extends Node {
  readonly handlers: NodeHandlers = {
    greet: (args: ToolArgs) => {
      const name = String(args.name ?? '').trim();
      if (name === '') throw new Error('greet wants a name');
      return `hello, ${name}`;
    },

    ui: (args: ToolArgs) => {
      const zh = pageLanguage(args) === 'zh-CN';
      const action = typeof args.action === 'string' ? args.action : '';
      const name = String(args.name ?? '').trim();
      const answer =
        action === 'greet' && name !== ''
          ? `${zh ? '你好' : 'hello'}, ${name}`
          : zh
            ? '你好'
            : 'Hello';
      return {
        format: 'divkit' as const,
        json: {
          card: {
            log_id: 'hello-ui',
            variables: [{ name: 'name', type: 'string', value: '' }],
            states: [
              {
                state_id: 0,
                div: {
                  type: 'container',
                  orientation: 'vertical',
                  item_spacing: 10,
                  items: [
                    { type: 'text', text: plain(answer), font_size: 20 },
                    {
                      type: 'input',
                      text_variable: 'name',
                      hint_text: zh ? '你的名字' : 'Your name',
                    },
                    {
                      type: 'text',
                      text: zh ? '打招呼' : 'Greet',
                      text_alignment_horizontal: 'center',
                      paddings: { top: 10, right: 14, bottom: 10, left: 14 },
                      background: [{ type: 'solid', color: '#4f46e5' }],
                      actions: [
                        {
                          url: 'node-agent://custom',
                          payload: { cap: 'ui', args: { action: 'greet', name: '@{name}' } },
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          templates: {},
        },
      };
    },
  };
}

export default HelloNode;
```

Notes that matter in practice:

- **Return text or structured data.** The caller (the agent, a page) renders what a handler returns. A
  string is the shape every existing node uses for a direct answer; a JSON object is fine when the
  caller needs fields. The `ui` capability returns the DivKit envelope described below.
- **Refusals are one line.** Throw an `Error`; the host turns it into `{ ok: false, error }` and the
  agent prints it. A stack trace across the bus is noise; say what was wrong with the arguments.
- **Validate as if the caller is foreign**, because it is: check types, trim, reject empty names, cap
  sizes. The schema is documentation, not enforcement.
- **`ui` is a capability like any other**: it is how a page is fetched, and it is offered to the model
  as a tool too. Its `node.caps.ui` entry carries the schema; `node.icon` carries the picture. For
  new nodes, return DivKit JSON and do not return a hand-written HTML document.
- **`pageLanguage(args)`** reads the visit's `language` (`en` by default; `zh-CN` is the other
  supported locale). The webui passes it on the first `ui` call and keeps it on every action.

## 4. Where the files go

The same node has two shapes, and they are not the same depth.

**In this repo, a package** — anything TypeScript needs:

```
node_agent/nodes/hello-node/
  package.json        name, version, publisher, type, scripts, deps, and the `node` block
  tsconfig.json       extends the workspace base config
  src/index.ts        the Node subclass (default export)
  src/ui.ts           pure functions that build the DivKit card
  src/i18n/en.json    sentences and display labels in English
  src/i18n/zh-CN.json sentences and display labels in Chinese
  src/icon.svg        the tab icon
  scripts/copy-assets.mjs
  test/index.test.ts
```

**In `nodes`, a project** (history, one unit per file) — **at most two directory levels**: `<node>/<file>`
or `<node>/src/<file>`. `src` is the only subdirectory name there is; `test/`, `dist/`, `i18n/` and
anything deeper are refused by the filesystem itself:

```
hello/package.json     the `node` block and the deps (no lock file: history is the only copy)
hello/src/index.ts     the Node subclass (the entry)
hello/src/ui.ts        the DivKit card builder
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
checkout (section 9), not in the project. A history project cannot keep `src/i18n/en.json` (that is a
third path segment), so either inline its few `Text` values in `src/i18n.ts` or use one flat module;
the packaged checkout uses the `src/i18n/*.json` folder described in section 5.

The `node` block in `package.json` is the manifest the SDK validates, so it must agree with the
code:

```json
{
  "name": "node-agent-hello",
  "version": "0.1.0",
  "type": "module",
  "publisher": "node-agent",
  "exports": { ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" } },
  "files": ["dist", "src/icon.svg"],
  "scripts": {
    "build": "tsc -p tsconfig.json && node scripts/copy-assets.mjs",
    "start": "node-agent-sdk ."
  },
  "dependencies": { "@node-agent/sdk": "^0.1.3" },
  "node": {
    "id": "hello",
    "desc": "Say hello to a name",
    "entry": "dist/index.js",
    "icon": "src/icon.svg",
    "i18n": "dist/i18n",
    "bindings": ["sessions"],
    "caps": {
      "greet": {
        "type": "object",
        "properties": { "name": { "type": "string" } },
        "required": ["name"],
        "callers": ["agent"]
      },
      "ui": { "type": "object" }
    }
  }
}
```

- `node.id` is what callers type before the dot and the package identity (`publisher/id`); there is no
  separate `packageId`. `node.entry` is the module the runtime imports, and its default export must be
  the class. `node.caps` maps every capability to its argument JSON Schema (an object with a `type`),
  because that is what the directory shows a model. `callers` (node names, `*`, or `[]`),
  `allow_edit_permission` and `expose` are optional policy fields the bus reads; the bus always marks
  `ui` as hidden from sibling nodes and from the permission editor.
- `node.icon` is an SVG path inside the package, or the SVG / a data URL itself. Keep it small; the
  shell draws it in the tab strip.
- `node.i18n` names the folder holding `en.json` and `zh-CN.json`; the SDK turns its `label.*` keys into
  the manifest's `labels`. `node.bindings`, when present, must be a non-empty list of unique binding
  names (`^[a-z][a-z0-9_-]{0,62}$`); omit it when the node keeps no bound objects.
- `version` must be semver (`1.2.3`), `type` must be `module`, and `publisher` is a stable name; the
  SDK refuses anything else. `bin` is optional; if present, its targets must include `node.entry`.
- `dist/` is build output: a `nodes` project does not store it, and `run-node` runs the source. For a
  history project, set `node.entry` to `src/index.ts`; for a packaged checkout, point it at the built
  entry such as `dist/index.js`.
- `scripts/copy-assets.mjs` is where `src/icon.svg` and `src/i18n/` are copied into `dist/` so the
  built manifest and `node.i18n` point at files that exist in the package.

## 5. The page: DivKit and its words

### Return a DivKit envelope

A `ui` capability returns a DivKit card. The webui shell embeds it in the panel iframe, loads the
renderer from `/webui/divkit/client.js` and calls the node through `/call`; the node never ships HTML,
CSS or JavaScript for its page.

```ts
{
  format: 'divkit',
  json: { card: { log_id: 'hello-ui', variables: [], states: [{ state_id: 0, div }] }, templates: {} },
  theme: 'system', // optional: 'light' | 'dark' | 'system'
}
```

- `json` is the DivKit document: `card` with `variables`, `states` (state `0` is the initial state) and
  optional `templates`; the shell passes it straight to `window.Ya.DivKit.render`.
- `format: 'divkit'` and `json.card` are both required. A malformed or missing envelope is an error in
  the panel, not a blank page.
- Keep the card builder in `src/ui.ts` as plain functions over JSON. The SDK does not prescribe helper
  types for DivKit; write `text`, `container`, `row` and `action` helpers for the parts you use.
- `theme` is optional; `system` follows the shell. For responsive layouts, declare an integer variable
  `{ type: 'integer', name: 'card_width', value: 0 }`, add
  `extensions: [{ id: 'size_provider', params: { width_variable_name: 'card_width' } }]` to a container,
  and use `@{card_width >= 820 ? 2 : 1}` for columns.
- Return only the DivKit envelope from `ui` when using DivKit. The shell owns the page wrapper, the
  renderer assets and the transport. For a page with its own HTML/CSS/JavaScript, see the React and
  browser-bundle section below.

### A React page, or any browser bundle

A `ui` capability may instead return a whole HTML document — a plain string, or
`{ format: 'html', html }`. This is the path for React server rendering and for any page that
needs its own CSS or client-side JavaScript.

```ts
// ui: server-render the same component the browser will hydrate
const html = renderToString(<App />);
return {
  format: 'html',
  html: `<!doctype html><html><head></head><body>
    <div id="root">${html}</div>
    <script type="module" src="/assets/client.js"></script>
  </body></html>`,
};
```

For the browser bundle, declare an `asset` capability beside `ui`:

```ts
asset: async ({ path }) => {
  if (!path.startsWith('assets/')) return null;
  return {
    content: await readFile(new URL(`../dist/${path}`, import.meta.url), 'utf8'),
    type: path.endsWith('.css') ? 'text/css' : 'text/javascript',
    cache: 'no-cache',
  };
};
```

The answer is either a string (UTF-8 text) or
`{ content, type?, encoding?: 'utf8' | 'base64', cache? }`. The webui calls it with `{ path, query }`
for `GET /panel/<node>/<path>`; it never reads the node's filesystem itself.

- The panel is served with `<base href="/panel/<node>/">` when it has no base of its own, so
  relative `./assets/...` URLs work.
- Vite's default root-relative `/assets/...` URLs are rewritten to the panel prefix. That keeps
  fonts and images referenced from a CSS file under the same node as well.
- A missing `asset` capability, a bad path (`..`, absolute paths) or a missing file is a 404 for that
  asset; the panel itself still renders.
- Use `Buffer` / `encoding: 'base64'` for binary files. Return `null` for a path the node does not
  serve.

### Subscribe to events in a panel

A panel calls only its own backend and subscribes only to topics published by that backend. For example, `notes` may call `notes.list` and use `subscribe('changed', refresh)`. If it needs another node, the `notes` backend calls that node through the Bus using its own permissions. For updates, the backend listens on the Bus and publishes a local event containing only the data its UI needs. `watchNodes()` and `subscribeSystem()` are reserved for the shell. The SDK gets the display language from the shell.

Existing clients may use `NodeAgentEvents.connect()`. Node UIs must never open an internal `/events` stream with `new EventSource()`. Only the shared WebUI transport opens physical streams.

A node UI runs in an isolated sandboxed iframe without the shell's same-origin privileges: it cannot read the parent or sibling DOM, cookies or native Web Storage, and cannot request `/panels` or another node's assets directly.

- Call tools with `fetch('/call', ...)`. The host loads SDK resources (`/sdk/...`) and this node's `/panel/<node>/...` resources; other paths are refused.
- The host keeps `localStorage` separated by tenant and node with a synchronous get/set/remove API. `sessionStorage`, `indexedDB` and `document.cookie` are unavailable.
- Bundle page module dependencies in the node. Direct `/sdk/browser.js`, `/sdk/i18n-client.js` and relative entry scripts are rewritten to host-loaded resources. Do not access `parent.document` or open internal SSE streams directly.

Bundled pages import `subscribe` from `@node-agent/sdk/browser`. In plain HTML, import the same function from `/sdk/browser.js` in a `<script type="module">`.

```js
import { subscribe } from '@node-agent/sdk/browser';

const unsubscribe = subscribe(
  ['agent', 'agent.helper'],
  (value, event) => render(event.topic, value),
  { onOpen: refresh, onError: showDisconnected },
);
```

For a single topic, use `subscribe('notes', renderNotes)`. The SDK resolves the node from the panel URL and uses WebUI's shared SSE stream. The callback receives the value and the full `{ node, topic, from, value }` event. TypeScript callers can use `subscribe<MyValue>(...)`.

The third argument is optional. `onOpen` runs after the initial subscription and each reconnect. Refresh current state here to pick up changes missed while disconnected. `onError` signals a connection interruption. The shared client retries automatically. Call `unsubscribe()` when the component unmounts. Other subscriptions stay active.

### System notifications (Web Push)

A node can raise a system notification the user sees even with no page open, through one capability:

- `system.push_notification` (open to every node, `callers: ["*"]`) takes `{ title?, body?, tag?, url? }`:
  a title or a body is required, and `url` must be a same-origin path (default `/`, so a click opens
  the shell). Every browser the user has turned notifications on in receives it; an empty list sends
  nothing. The answer is `{ sent, failed, removed }` — `removed` counts the subscriptions the push
  service reported gone (404 / 410) and that were dropped.

The reader turns notifications on and off in the system page's notification card; a node neither
registers nor lists subscriptions. There is no switch on a message: every registered browser gets it.
iOS Safari delivers Web Push only to an installed PWA served over https.

### Actions and variables

Every click is a DivKit custom action back to a capability. Use a local capability in the payload.

```ts
// A capability on this node (the shell prefixes boot.node):
{
  url: 'node-agent://custom',
  payload: { cap: 'ui', args: { action: 'save', name: '@{name}' } },
}
```

- Inputs bind DivKit variables: an input uses `text_variable: 'name'` (and a select uses
  `value_variable`). A payload string may interpolate a variable with `@{name}`; the client replaces
  it with the current value when the action fires. The shell merges the visit's `uiArgs` (for example
  `language`) into the action's `args`, with the action's own arguments winning.
- DivKit treats `@{...}` and `\` in strings as expressions. Escape literal `@{` as `\@{` and a
  literal backslash as `\\` in any text that could come from a user or a file; keep one `plain()`
  helper and use it for every displayed string.
- A custom action's answer is handled like this: if it is a DivKit envelope, the shell renders that
  new card; otherwise the shell calls `<node>.ui` again with the visit's `uiArgs` unless the payload
  says `refresh: false`. Return the next card from the action, or let the refresh call `ui` build it.
- Each answer is a fresh card. The shell destroys the old renderer instance and renders the new
  document, so variable defaults in the new card are what the reader sees. Do not depend on the
  previous card's input values staying in the client; put the current values in `variables` or in the
  new card's text.
- Keep all rendering logic on the server: the card is plain JSON, and the same `ui` capability is
  also how an action changes tabs, submits a form or reloads after an error. No module-level state:
  the card is rebuilt from the node's current data on every call.

### Words and labels

Put sentences in the same per-language resource folder the manifest names (`node.i18n`):

```json
// src/i18n/en.json
{
  "title": "Hello",
  "count": "{n} waiting",
  "label": {
    "node": "Hello",
    "desc": "Say hello to a name",
    "caps": { "greet": "Greet", "ui": "Hello page" },
    "args": { "greet": { "name": "Name" } }
  }
}
```

`src/i18n/zh-CN.json` carries the same keys in Chinese. Nested objects are flattened with dots
(`count`, `form.name`); every key must have a non-empty English value because English is the
fallback. Load and use the resource in the handler:

```ts
import { loadResource, pageLanguage, resourceTexts } from '@node-agent/sdk';

const RESOURCE = loadResource(new URL('./i18n/', import.meta.url));
const TEXTS = resourceTexts(RESOURCE);

ui: (args: ToolArgs) => {
  const language = pageLanguage(args);
  const t = (key: string, params?: Record<string, string | number>): string =>
    TEXTS[key]?.get(language, params) ?? key;
  return buildCard({ language, title: t('title') });
}
```

- `pageLanguage(args)` returns the visit's language when it is `en` or `zh-CN`, and defaults to
  English otherwise. The webui resolves the user's language and passes it as `args.language` on the
  first call and on every custom action; do not read `Accept-Language` inside a node.
- `resourceTexts()` returns one `Text` per key. `text.get(language, params)` fills `{name}` placeholders
  and falls back to English. For a small or history-project page, `new Text({ en: 'Save', 'zh-CN': '保存' })`
  does the same without a folder.
- The `label.*` keys become the manifest `labels` (`label.node`, `label.desc`, `label.caps.<cap>`,
  `label.args.<cap>.<arg>`); the bus and the directory show canonical identifiers but UI lists display
  the translated label. Keep them in the same resource files; a missing label falls back to the
  identifier.
- A DivKit node needs only `loadResource`, `resourceTexts`, `pageLanguage` and `Text`; the webui
  builds the page wrapper and sends the visit's language and actions back to the node.

## 6. Calling other nodes, events and bindings

From inside a handler:

```ts
const rows = await this.ctx.call<{ items: unknown[] }>('todo', 'list', {});
this.ctx.publish('progress', { done: 3 });
const res = await this.ctx.fetch('https://example.com/data.json');
await this.ctx.subscribe?.('todo.changed', 'todo');
```

- `ctx.call(node, cap, args)` takes the two halves of the address, resolves **the value**, and throws
  when the other node refused or the call ran out of time. There is no `{ ok }` to unwrap: a failure is
  this call's failure. The host fills in `from`, the tenant and a deadline, so the callee knows who
  asked and for how long. A call with no caller deadline uses the host's `NODE_AGENT_CALL_DEADLINE_MS`
  ceiling; a long streaming turn should carry its own deadline from the invocation.
- `ctx.publish(topic, value)` is fire-and-forget: nobody answers, and nobody is told if there was no
  listener. To receive events, implement `onEvent(topic, value, from)` on the `Node` class and call
  `ctx.subscribe(topic, publisherNode)` for the node whose events you want; `ctx.unsubscribe` stops
  it. The host makes a fresh node for every event, just as it does for every call. Events are not
  replayed, so use a capability call when the answer matters.
- `ctx.fetch` is the host's `fetch`, so a test can replace it and a deployment can put a proxy in
  front of it.
- `ctx.deadline` and `ctx.signal` say how long the invocation may still run: check the deadline before
  a long loop, and pass `ctx.signal` down to anything that can be aborted.
- `ctx.listNodes()` and `ctx.listCapabilities(node)` read the bus directory, when the transport offers
  one. Both are optional and may reject on a transport without a directory; do not assume a sibling
  node exists just because it is documented.
- `ctx.createSubNode({ name, packageRoot?, definition? })` starts another node on the same bus under
  this tenant, and `ctx.destroySubNode(name)` stops one this host started. The returned `SubNode` has
  `name`, `tenantId` and `stop()`; a transport that cannot open a second session refuses instead.

### Bindings: one object per tenant

When a node needs something that outlives one invocation — a session table, a connection pool, a
background manager — declare the key in `package.json` and keep the object with `ctx.bind`:

```json
{ "node": { "id": "hello", "bindings": ["sessions"], "caps": { "ui": { "type": "object" } } } }
```

```ts
import { requireBindings } from '@node-agent/sdk';

const sessions = requireBindings(this.ctx).bind('sessions', (scope) => new SessionPool(scope));
```

`ctx.bind(key, create)` runs `create(scope)` on the first call for a tenant and returns the same object
for every later call with that key and tenant; another tenant gets another object. The host never
inspects, serializes or disposes the object. `create` receives a `BindingScope` that has no invocation
deadline: `tenantId`, `nodeId`, `nodeAgentHome`, `home`, `unit`, `call`, `publish`, `subscribe` /
`unsubscribe`, `listNodes`, `listCapabilities`, `fetch`, `createSubNode` and `destroySubNode`. A factory
that throws caches nothing. `ctx.unbind(key)` drops the reference — end the object yourself first,
because the host does not call `dispose`. Keys not declared in `node.bindings` are refused.

## 7. Persistence: history in the cloud, the disk at the edge

**A node must not keep anything it wants to keep in its process.** A process is replaced — a restart, a
redeploy, a container recreated — and whatever it held only in the Node instance is gone with it. Every
request should be as stateless as possible, so anything that has to outlive the call is written down
before the handler returns.

The SDK gives a node **one persistence interface: `Unit`**. Define a `Unit` subclass, then make one with
`ctx.unit(UnitClass, unitId)`. The SDK picks the store from the node's registration — a private local
node and a shared cloud node use the same API — and handles revisions for you. A node does not branch
on deployment type and does not choose between history and files.

```ts
import { Node, Unit, type NodeHandlers } from '@node-agent/sdk';

class Counter extends Unit<{ n: number }> {
  meta = { n: 0 };

  async bump(): Promise<number> {
    await this.load();
    this.meta.n += 1;
    await this.save();
    return this.meta.n;
  }
}

export class CounterNode extends Node {
  readonly handlers: NodeHandlers = {
    bump: async () => this.ctx.unit(Counter, 'state/counter').bump(),
  };
}

export default CounterNode;
```

How `Unit` works:

- `meta` is the JSON-serializable value the unit keeps; give it a default on the class. The SDK stores it
  under the current user and this node automatically, so a node's `unitId` only has to be unique among
  its own units.
- `load()` reads the saved unit into `meta` and `revision`, leaving `meta` untouched if the unit does
  not exist yet. Call it before reading or changing state.
- `save()` writes `meta` as the next revision; `delete()` removes the unit. If another writer changed
  the unit first, the write is refused as a conflict — catch the error, `load()` again and retry.
- Use one unit per thing, not one blob for everything: one for settings, one for a task list, one per
  document. The unit boundary is what makes a save small and a conflict local.
- Durable state means anything a user would miss after a restart: settings, drafts, counters, installed
  items, task progress. Parsed pages, open sockets and directory listings stay in memory.

Do not write application state to your own files, and do not call the `history` node directly for
storage; `Unit` is the SDK's persistence contract and keeps the same node code working wherever the
SDK runs it.

## 8. Running it

The runtime is the SDK's, not the package's. One command starts one package — or several, each with its
own connection:

```console
$ node-agent-sdk .                        # this package, on NODE_AGENT_BUS_URL / NODE_AGENT_TOKEN
$ npx node-agent-sdk ../hello              # any package directory
$ NODE_AGENT_BUS_URL=ws://127.0.0.1:8788 NODE_AGENT_TOKEN=demo-token node-agent-sdk ../hello
```

The environment says the same things a command line would: `NODE_AGENT_BUS_URL`,
`NODE_AGENT_TOKEN`, `NODE_AGENT_TENANT`, `NODE_AGENT_TRANSPORT` (`websocket` is the default;
`legacy` is only for the Python bus and older deployments), and `NODE_AGENT_CALL_DEADLINE_MS` for the
host's call ceiling. The runner loads `package.json`, validates the manifest, starts a `NodeHost` and
keeps the capabilities registered until `SIGINT` / `SIGTERM`.

`servePackage(directory, options)` is the same runtime as a function. It returns a `NodeHost` after the
node has joined; call `host.stop()` to unregister it. `options` can override `url`, `token`, `tenantId`,
`transport`, and can set `id` (register the same package under another bus name, renaming both `name`
and `packageId`) and `label` (a localized display name for the directory):

```ts
import { fileURLToPath } from 'node:url';
import { servePackage, servePackages } from '@node-agent/sdk';

// One package:
const one = await servePackage(fileURLToPath(new URL('..', import.meta.url)), { id: 'hello-local' });
console.log(`${one.manifest.name}: joined`);
await one.stop();

// Several packages in this process; all hosts are stopped if one fails to join.
const hosts = await servePackages([fileURLToPath(new URL('..', import.meta.url))]);
for (const host of hosts) await host.stop();
```

A package does not need its own `src/serve.ts`; `node-agent-sdk .` is enough. If a package ships a
custom executable, make it both the executable and the module `node.entry` names: it must
default-export the `Node` class, and it must guard its CLI code so importing it for `NodeHost` does not
start a second host. `servePackages([...])` is the multi-package form of the same call.

## 9. Testing it

A test that uses the SDK host catches wrong addresses, missing manifest schemas and refusals the
caller would hit. The SDK host makes that cheap: give it the package's manifest and class, and drive
it through `NodeHost` with a fake `BusSession` (fast, no network) or a real `WebSocketBusSession`
when the test needs the bus itself.

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  NodeHost,
  nodeManifestOfPackage,
  type BusSession,
} from '@node-agent/sdk';
import HelloNode from '../src/index.ts';

function memoryBus(): BusSession {
  return {
    async connect() {},
    async close() {},
    async register() {},
    async unregister() {},
    onCall() {},
    async listNodes() { return []; },
    async reply() {},
    async call() { throw new Error('no outbound call in this test'); },
    publish() {},
  };
}

test('hello.greet answers and refuses over the host', async () => {
  const host = new NodeHost({
    definition: {
      manifest: nodeManifestOfPackage(fileURLToPath(new URL('..', import.meta.url))),
      Node: HelloNode,
    },
    bus: memoryBus(),
  });
  await host.start('ws://test', 'test-token');
  try {
    const answer = await host.invoke({
      id: 'call-1', type: 'call', from: 'agent', to: 'hello', tenantId: 'test',
      deadline: Date.now() + 5_000,
      payload: { cap: 'greet', args: { name: 'ada' } },
    });
    assert.deepEqual(answer, { ok: true, value: 'hello, ada' });
    const refused = await host.invoke({
      id: 'call-2', type: 'call', from: 'agent', to: 'hello', tenantId: 'test',
      deadline: Date.now() + 5_000,
      payload: { cap: 'greet', args: {} },
    });
    assert.equal(refused.ok, false, 'a missing name is refused');
  } finally {
    await host.stop();
  }
});
```

For a real bus, replace `memoryBus()` with `new WebSocketBusSession()` and start the host at the bus
URL after the test bus is listening; a caller can then `connect`, `register` its own manifest and
`call` the address. `nodeManifestOfPackage` reads and validates the real `package.json`, so a test
that uses it also checks the manifest the bus will see.

- `node --test test/*.test.ts` runs TypeScript tests on Node 23.6+ (type stripping; no build needed),
  and repository packages use `node --import ./test/ts-resolve.mjs --test test/*.test.ts` when imports
  resolve workspace packages to source. Keep tests in the package `test/` directory — a `nodes`
  project cannot hold it, because `test/` is a third path segment and only `src` is allowed there.
- Keep manifest assertions: `node.caps` names exactly the handlers the class exports, every cap schema
  has a `type`, and `node.i18n`/labels cover both English and Chinese.
- For a DivKit page, call `ui` through the host and assert `format === 'divkit'`, the card has the
  expected variable/action payload, and `language: 'zh-CN'` changes the visible words. Assert that the
  response is not an HTML string; new nodes should never return HTML.
- Assert both an answer and a refusal, and that `dispose()` runs; when a node uses `ctx.bind`, test two
  calls for the same tenant and one for another tenant to prove the object is shared and then cleared
  by `ctx.unbind`.

## 10. Checklist

- [ ] `package.json` has `type: "module"`, `publisher`, a semver `version`, and a `node` block with
      `id`, `desc`, `entry`, `caps` (one JSON Schema each), and `icon`; optional `bindings` and `i18n`
      are valid; `entry` default-exports the `Node` class; if `bin` exists it includes `entry`.
- [ ] The class extends `Node`, takes `ctx`, and every handler validates its arguments, answers text
      or structured data, and refuses with one-line errors.
- [ ] Unknown capabilities are refused by the host by name instead of answering `undefined`.
- [ ] Nothing request-scoped lives in a module-level variable; `dispose()` cleans up per-invocation
      resources; tenant-level objects use `ctx.bind` and declared `node.bindings`.
- [ ] `ui` returns `{format: 'divkit', json: ...}`, with a card, variables and custom actions using
      `node-agent://custom`; literal `@{` and backslashes are escaped; no new node returns HTML.
- [ ] Page words use `pageLanguage` + `resourceTexts` (or `Text`), labels cover every cap and argument
      in both `en.json` and `zh-CN.json`, and action payloads keep the visit's `uiArgs`.
- [ ] Durable state uses `ctx.unit(...)` only; the SDK chooses the underlying store, no direct
      history/file storage decisions, and nothing durable lives only in memory.
- [ ] The package depends only on `@node-agent/sdk`; no sibling node package is imported. Tests host
      the package with `NodeHost`, assert an answer and a refusal, and `npm run build` passes.
