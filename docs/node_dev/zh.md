# 使用和编写 node

node 是总线上的一个具名参与者：它声明若干能力，并回答这些能力。其他东西——agent、别的 node、浏览器页面——只能通过总线调用 `node_id.capability` 来接触它。没有代码 import 它，所以一个 node 可以独立添加、替换，甚至用别的语言实现，而 agent 不需要任何改动。

本文分两部分。第一部分讲怎么*使用*这个 node：它的页面和它回答的能力。其余部分是*编写* node 的实践指南：契约、文件放在哪里、怎么写 DivKit 页面、状态存在哪里，以及怎么运行和测试。`nodes` node 通过自己的 `read-dev-doc` 能力提供这份文档，所以页面上的 **Doc** 标签显示的就是你正在读的内容；agent 不 checkout 代码也能读。

- [1. 使用这个 node](#1-使用这个-node)
- [2. node 契约](#2-node-契约)
- [3. 一个最小的 DivKit node](#3-一个最小的-divkit-node)
- [4. 文件放在哪里](#4-文件放在哪里)
- [5. 页面：DivKit 和它的文字](#5-页面divkit-和它的文字)
  - [返回 DivKit envelope](#返回-divkit-envelope)
  - [React 页面或其他浏览器 bundle](#react-页面或其他浏览器-bundle)
  - [Action 和变量](#action-和变量)
  - [文字和标签](#文字和标签)
- [6. 调用其他 node、事件和 bindings](#6-调用其他-node事件和-bindings)
  - [Bindings：每个租户一个对象](#bindings每个租户一个对象)
- [7. 持久化：云上写 history，边缘写磁盘](#7-持久化云上写-history边缘写磁盘)
- [8. 运行它](#8-运行它)
- [9. 测试它](#9-测试它)
- [10. 检查清单](#10-检查清单)

---

## 1. 使用这个 node

`nodes` 把 node *项目*保存在 history 里，并启动你要求它启动的项目。它没有宿主机文件系统，也没有 `exec`：读写都是 history 单元，启动的都是它自己物化出来的项目。

页面是一个 DivKit 卡片，有四个标签：

| 标签 | 内容 |
| --- | --- |
| **Home** | 中央输入框——提示 **I want** / **我 想要**——把一段本地化、详细的提示（`nodes` 是什么、环境、全部能力接口）连同请求发给 `agent.chat_no_wait`。打开时默认在这里。 |
| **Nodes** | 每个项目一张卡：入口文件、进程状态（`running`、`exited`、`failed`、`killed`、`timeout`、`stopped`）和 Start / Stop 按钮。 |
| **Files** | history 浏览器：文件树、编辑器、Save。 |
| **Doc** | 这份指南，由 `read-dev-doc` 渲染。 |

每个标签都是回到 `nodes.ui` 的 custom action；页面状态不保存在 node 外面。

每个能力（项目是 history 里的目录，路径是 `<node>/<file>` 或 `<node>/src/<file>`）：

| 能力 | 参数 | 回答 |
| --- | --- | --- |
| `nodes.read` | `{path, offset?, limit?}` | 文件文本；被截断时带标记 |
| `nodes.write` | `{path, content}` | `wrote <path> (n bytes, m lines)` |
| `nodes.edit` | `{path, old, new, replaceAll?}` | `edited <path> (n replacements)`；文本不存在或有歧义时拒绝 |
| `nodes.delete` | `{path}` | `deleted <path>`，或目录一并删除的文件数 |
| `nodes.list` | `{path?}` | 每行一个条目：`d <dir>/` 或 `f <file>  <bytes>` |
| `nodes.glob` | `{pattern, path?}` | 匹配路径，每行一个 |
| `nodes.grep` | `{pattern, path?, glob?}` | 每个匹配一行：`<path>:<line>: <text>` |
| `nodes.files-tree` | `{path?}` | 页面文件树用的 JSON 条目 |
| `nodes.files-read` | `{path}` | JSON preview：`{ok, kind: text\|image, …}`，或拒绝 |
| `nodes.files-write` | `{path, content, expectedRevision?}` | JSON 和新 revision；revision 过期会拒绝 |
| `nodes.run-node` | `{path, args?, name?, yield_ms?, timeout_ms?, max_output?}` | session 行和第一批输出，或退出行；项目在权限沙箱里的临时目录启动 |
| `nodes.list-nodes` | `{}` | 项目列表及本实例启动的进程：node_name 和 status |
| `nodes.restore` | `{}` | 核对 run registry，并重启重启前处于 running 的项目节点；runtime 在 stack 启动后调用 |
| `nodes.kill-node` | `{name?, session_id?}` | 停止 run-node 启动的进程 |
| `nodes.read-dev-doc` | `{language?}` | 这份开发指南；`language` 为 `zh-CN` 时返回中文 |
| `nodes.ui` | `{tab?, action?, …}` | 页面卡片；所有 action 回到这里 |

每个能力都必须校验参数。`run-node` 在启动项目之前先确认项目文件存在、入口可读；`kill-node` 只停止本实例记录过的进程。

## 2. node 契约

一个 node 包至少包含 `package.json` 和入口模块。入口模块 default export 一个继承 `Node` 的类；类上的 `handlers` 对象就是能力表。

- **一个调用一个实例。** host 创建 node、调用一个 handler，并在 `finally` 里调用 `dispose()`。请求状态放在实例或 `this.ctx` 上，绝不放进模块级变量。事件 handler 也会得到新实例。
- **长生命周期状态要显式。** 需要在调用之间保留、每个租户一个的对象，在 `node.bindings` 里声明 key，并用 `ctx.bind(key, create)` 保存；持久值用 `ctx.unit(...)`（第 7 节）。其他东西留在本次调用里。
- **`ctx` 是唯一的进出口。** 它提供 `tenantId`、`from`、`nodeId`、`nodeAgentHome`、`home`、`deadline`、`signal`、`call`、`publish`、`fetch`、`unit`、`bind` / `unbind`、`listNodes`、`listCapabilities`、`subscribe` / `unsubscribe`、`createSubNode` / `destroySubNode`。没有 `this.id`，没有 `this.call`，也没有隐含的进程目录。
- **node 包只依赖 `@node-agent/sdk`，不能依赖兄弟 node 包。** 需要别的 node 的东西就调用它。

## 3. 一个最小的 DivKit node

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
            states: [{
              state_id: 0,
              div: {
                type: 'container',
                orientation: 'vertical',
                item_spacing: 10,
                items: [
                  { type: 'text', text: plain(answer), font_size: 20 },
                  { type: 'input', text_variable: 'name', hint_text: zh ? '你的名字' : 'Your name' },
                  {
                    type: 'text',
                    text: zh ? '打招呼' : 'Greet',
                    text_alignment_horizontal: 'center',
                    paddings: { top: 10, right: 14, bottom: 10, left: 14 },
                    background: [{ type: 'solid', color: '#4f46e5' }],
                    actions: [{
                      url: 'node-agent://custom',
                      payload: { cap: 'ui', args: { action: 'greet', name: '@{name}' } },
                    }],
                  },
                ],
              },
            }],
          },
          templates: {},
        },
      };
    },
  };
}

export default HelloNode;
```

实践中重要的几点：

- **返回文本或结构化数据。** 调用者（agent、页面）负责渲染 handler 的返回值。字符串是现有 node 对直接回答的通用形状；调用者需要字段时返回 JSON 对象也可以。`ui` 返回下面描述的 DivKit envelope。
- **拒绝只有一行。** 抛 `Error`；host 会变成 `{ ok: false, error }`，页面和 agent 都能直接展示。
- **不要捕获所有异常。** 只把可理解的用户错误转成拒绝；真正的 bug 让 host 记录堆栈。
- **参数先校验。** 不要把 `String(args.name)` 当成一定存在；缺字段、类型不对、路径越界都要在做事前拒绝。

## 4. 文件放在哪里

一个最小的包里：

```text
hello/
  package.json
  src/index.ts
  src/icon.svg
  src/i18n/en.json
  src/i18n/zh-CN.json
  scripts/copy-assets.mjs
  tsconfig.json
```

`package.json` 的 `node` 块：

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

- `node.id` 是调用者在点号前输入的名字，也是包身份（`publisher/id`）；没有单独的 `packageId`。`node.entry` 是运行时 import 的模块，default export 必须是 node 类。
- `node.caps` 把每个能力映射到参数 JSON Schema（必须是带 `type` 的对象），目录会把这份 schema 展示给模型。`callers`（node 名、`*` 或 `[]`）、`allow_edit_permission`、`expose` 是总线会读的可选策略字段；`ui` 永远对兄弟 node 和权限编辑器隐藏。
- `node.icon` 是包内 SVG 路径，或者 SVG / data URL 本身。保持小；shell 在标签栏画它。
- `node.i18n` 指向包含 `en.json` 和 `zh-CN.json` 的目录；SDK 把其中 `label.*` 变成 manifest 的 `labels`。`node.bindings` 如果存在，必须是非空且不重复的 binding 名列表（`^[a-z][a-z0-9_-]{0,62}$`）；没有绑定对象时省略。
- `version` 必须是 semver（`1.2.3`），`type` 必须是 `module`，`publisher` 必须是稳定名字；`bin` 可选，如果存在，目标必须包含 `node.entry`。
- `dist/` 是构建产物：`nodes` 项目不保存它，`run-node` 运行源码。history 项目把 `node.entry` 设为 `src/index.ts`；已打包的 checkout 指向 `dist/index.js` 这类构建入口。
- `scripts/copy-assets.mjs` 负责把 `src/icon.svg` 和 `src/i18n/` 复制进 `dist/`，保证构建后 manifest 和 `node.i18n` 指向真实存在的文件。

## 5. 页面：DivKit 和它的文字

### 返回 DivKit envelope

`ui` 可以返回 DivKit 卡片。webui shell 把它嵌进 panel iframe，从 `/webui/divkit/client.js` 加载渲染器，并通过 `/call` 调 node；node 不需要为页面提供 HTML、CSS 或 JavaScript。

```ts
{
  format: 'divkit',
  json: { card: { log_id: 'hello-ui', variables: [], states: [{ state_id: 0, div }] }, templates: {} },
  theme: 'system', // 可选：'light' | 'dark' | 'system'
}
```

- `json` 是 DivKit 文档：`card` 带 `variables`、`states`（`0` 是初始状态）和可选 `templates`；shell 原样交给 `window.Ya.DivKit.render`。
- `format: 'divkit'` 和 `json.card` 都必需；格式不对不是空白页，而是 panel 里的错误。
- 把卡片构造器放在 `src/ui.ts`，写成对 JSON 的纯函数。SDK 不规定 DivKit 辅助类型；为你用到的部分写 `text`、`container`、`row`、`action` helper。
- `theme` 可选；`system` 跟随 shell。响应式布局可以声明整数变量 `{ type: 'integer', name: 'card_width', value: 0 }`，在容器上加 `extensions: [{ id: 'size_provider', params: { width_variable_name: 'card_width' } }]`，再用 `@{card_width >= 820 ? 2 : 1}` 控制列数。
- 用 DivKit 时只从 `ui` 返回 DivKit envelope。shell 拥有页面外壳、渲染器资源和传输；需要自己的 HTML/CSS/JavaScript 时看下一节。

### React 页面或其他浏览器 bundle

`ui` 也可以返回完整 HTML 文档——字符串，或 `{ format: 'html', html }`。这是 React 服务端渲染以及任何需要自己 CSS / 客户端 JavaScript 的页面的路径。

```ts
// ui：服务端渲染浏览器稍后要 hydrate 的同一个组件
const html = renderToString(<App />);
return {
  format: 'html',
  html: `<!doctype html><html><head></head><body>
    <div id="root">${html}</div>
    <script type="module" src="/assets/client.js"></script>
  </body></html>`,
};
```

浏览器 bundle 由 `ui` 旁边的 `asset` 能力提供：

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

回答可以是字符串（UTF-8 文本），或 `{ content, type?, encoding?: 'utf8' | 'base64', cache? }`。webui 会用 `{ path, query }` 调它来响应 `GET /panel/<node>/<path>`；webui 不直接读 node 的文件系统。

- 页面没有自己的 `<base>` 时，webui 会注入 `<base href="/panel/<node>/">`，所以相对的 `./assets/...` 能用。
- Vite 默认的根相对 `/assets/...` 会被改写到 panel 前缀下；CSS 里引用的字体和图片也会落在同一个 node 下。
- 没有 `asset` 能力、路径非法（`..`、绝对路径）或文件不存在，只让这个资源 404；panel 本身仍然渲染。
- 二进制文件用 `Buffer` / `encoding: 'base64'`；不提供的路径返回 `null`。

### 在面板中订阅事件

面板只调用本节点后端，只订阅本节点发布的主题。例如 `notes` 页面可以调用 `notes.list`，用 `subscribe('changed', refresh)` 监听本节点的变化。需要访问其他节点时，由 `notes` 后端以自身权限通过 Bus 调用。需要接收其他节点的更新时，由后端订阅 Bus，再将页面需要的数据发布为本节点的事件。`watchNodes()` 和 `subscribeSystem()` 仅供外壳使用。SDK 从外壳接收显示语言。

允许现有代码使用 `NodeAgentEvents.connect()`。节点 UI 禁止使用 `new EventSource()` 连接内部 `/events`，由 WebUI 公共传输层统一建立物理连接。

节点 UI 在隔离的 sandbox iframe 中运行，没有 shell 的同源权限：不能读取父页面或兄弟节点的 DOM、Cookie、原生 Web Storage，也不能直接请求 `/panels` 或其他节点的资源。

- 通过 `fetch('/call', ...)` 调用工具；SDK 资源（`/sdk/...`）和本节点的 `/panel/<node>/...` 资源由宿主代为加载，其他路径会被拒绝。
- `localStorage` 由宿主按租户和节点隔离保存，只保留同步读写接口；`sessionStorage`、`indexedDB`、`document.cookie` 不可用。
- 页面脚本的模块依赖应由节点自行打包；直接写的 `/sdk/browser.js`、`/sdk/i18n-client.js` 和相对入口由宿主改写为可加载的资源。不要在页面中访问 `parent.document` 或自行创建内部 SSE 连接。

打包的页面从 `@node-agent/sdk/browser` 导入 `subscribe`。原生 HTML 页面的 `<script type="module">` 可以从 `/sdk/browser.js` 导入同一函数。

```js
import { subscribe } from '@node-agent/sdk/browser';

const unsubscribe = subscribe(
  ['agent', 'agent.helper'],
  (value, event) => render(event.topic, value),
  { onOpen: refresh, onError: showDisconnected },
);
```

只订阅一个主题时可以写 `subscribe('notes', renderNotes)`。SDK 从面板地址识别当前节点，复用 WebUI 的 SSE。回调收到事件值和完整的 `{ node, topic, from, value }`。TypeScript 支持 `subscribe<MyValue>(...)`。

第三个参数可省略。首次订阅成功和断线重连后都会调用 `onOpen`，可在这里重新读取当前状态，补上断线期间的变化。`onError` 用于提示连接中断，共享客户端会自动重试。组件卸载时调用 `unsubscribe()`，其他订阅仍然有效。

### 系统通知（Web Push）

页面关着也能弹系统通知，只用一个能力：

- `system.push_notification`（对所有节点开放，`callers: ["*"]`）收 `{ title?, body?, tag?, url? }`：
  title 和 body 至少一个，`url` 必须是同源路径（默认 `/`，点一下打开外壳）。用户在通知卡片里开过通知的每个
  浏览器都会收到；列表为空则什么都不发。返回 `{ sent, failed, removed }`，`removed` 是推送服务报告已失效
  （404 / 410）并已剔除的订阅数。

用户自己在 system 设置页的通知卡片里开关本浏览器的通知，节点不登记、也不列举订阅。消息没有开关：登记了的浏览器
都会收到。iOS Safari 只向已安装的 PWA 投递 Web Push，且页面必须是 https。

### Action 和变量

每次点击都是 DivKit custom action，回到一个能力。payload 指定当前节点的能力。

```ts
// 本 node 上的能力（shell 会补 boot.node）：
{
  url: 'node-agent://custom',
  payload: { cap: 'ui', args: { action: 'save', name: '@{name}' } },
}
```

action 会带着访问者的 `language` 和原来的 `uiArgs` 回来；页面不需要自己保存这些。输入用 `text_variable` 绑定变量，`@{name}` 在发回前由 DivKit 替换。

### 文字和标签

`src/i18n/en.json` 和 `src/i18n/zh-CN.json` 使用同一组 key：

```json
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

`src/i18n/zh-CN.json` 用中文写同样的 key。嵌套对象会按点展平（`count`、`form.name`）；每个 key 都要有非空英文值，因为英文是 fallback。handler 里这样加载：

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

- `pageLanguage(args)` 在访问语言是 `en` 或 `zh-CN` 时返回它，否则默认英文。webui 会解析用户语言并在首次调用和每个 custom action 上通过 `args.language` 传入；node 内不要读 `Accept-Language`。
- `resourceTexts()` 每个 key 返回一个 `Text`。`text.get(language, params)` 填 `{name}` 占位符并 fallback 到英文。小页面或 history 项目页面可以直接 `new Text({ en: 'Save', 'zh-CN': '保存' })`。
- `label.*` 变成 manifest 的 `labels`（`label.node`、`label.desc`、`label.caps.<cap>`、`label.args.<cap>.<arg>`）；目录显示规范 id，UI 列表显示翻译后的标签。缺失 label 时回退到 id。

## 6. 调用其他 node、事件和 bindings

handler 里：

```ts
const rows = await this.ctx.call<{ items: unknown[] }>('todo', 'list', {});
this.ctx.publish('progress', { done: 3 });
const res = await this.ctx.fetch('https://example.com/data.json');
await this.ctx.subscribe?.('todo.changed', 'todo');
```

- `ctx.call(node, cap, args)` 接收地址的两半，解析**值**，对方拒绝或超时会抛错。不需要解 `{ ok }`；失败就是这次调用失败。host 会填 `from`、租户和 deadline，被调用方知道谁问、能花多久。
- `ctx.publish(topic, value)` 是 fire-and-forget：没人回答，没有监听者也不会被告知。接收事件要在 `Node` 类上实现 `onEvent(topic, value, from)`，并对发布者 node 调 `ctx.subscribe(topic, publisherNode)`；`ctx.unsubscribe` 停止。事件不重放，答案重要时用能力调用。
- `ctx.fetch` 是 host 的 `fetch`，测试可以替换，部署可以在前面放代理。
- `ctx.deadline` 和 `ctx.signal` 说明本次调用还能运行多久：长循环前检查 deadline，把 `ctx.signal` 传给可中止的操作。
- `ctx.listNodes()` 和 `ctx.listCapabilities(node)` 读总线目录；两者可选，没有目录的 transport 可能拒绝。不要因为文档写了某个兄弟 node 就假设它一定存在。
- `ctx.createSubNode({ name, packageRoot?, definition? })` 在同一总线、同一租户下启动另一个 node；`ctx.destroySubNode(name)` 停止本 host 启动的 node。返回的 `SubNode` 有 `name`、`tenantId` 和 `stop()`。

### Bindings：每个租户一个对象

```json
{ "node": { "id": "hello", "bindings": ["sessions"], "caps": { "ui": { "type": "object" } } } }
```

```ts
import { requireBindings } from '@node-agent/sdk';

const sessions = requireBindings(this.ctx).bind('sessions', (scope) => new SessionPool(scope));
```

`ctx.bind(key, create)` 在租户第一次调用时运行 `create(scope)`，之后同一 key、同一租户返回同一对象；其他租户得到另一个对象。host 不检查、不序列化、也不销毁它。`create` 收到没有调用 deadline 的 `BindingScope`：`tenantId`、`nodeId`、`nodeAgentHome`、`home`、`unit`、`call`、`publish`、`subscribe` / `unsubscribe`、`listNodes`、`listCapabilities`、`fetch`、`createSubNode`、`destroySubNode`。factory 抛错时不缓存。`ctx.unbind(key)` 只丢引用——对象要自己结束，host 不会调用 `dispose`。没有在 `node.bindings` 声明的 key 会被拒绝。

## 7. 持久化：云上写 history，边缘写磁盘

**node 不能把要保留的东西只放在进程里。** 进程会被替换——重启、重新部署、容器重建——只存在 Node 实例里的东西会一起消失。每个请求都应尽量无状态；必须活过这次调用的东西，在 handler 返回前写下来。

SDK 给 node **一个持久化接口：`Unit`**。定义 `Unit` 子类，然后用 `ctx.unit(UnitClass, unitId)` 创建。SDK 根据 node 的注册选择 store——私有本地 node 和共享云 node 用同一套 API——并替你处理 revision。node 不按部署类型分支，也不在 history 和文件之间做选择。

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

`Unit` 的工作方式：

- `meta` 是 unit 保存的 JSON 可序列化值；在类上给它默认值。SDK 自动按当前用户和这个 node 存储，所以 `unitId` 只需在 node 自己的 unit 里唯一。
- `load()` 把保存的 unit 读进 `meta` 和 `revision`；unit 不存在时不动 `meta`。读写状态前先调用。
- `save()` 把 `meta` 写成下一个 revision；`delete()` 删除 unit。如果别的写入者先改了，写入会作为冲突被拒绝——捕获错误，重新 `load()` 再试。
- 一个东西一个 unit，不要把所有东西塞一个 blob：设置一个、任务列表一个、每个文档一个。unit 边界让保存小、冲突局部。
- 持久状态是用户重启后会丢失的东西：设置、草稿、计数器、安装项、任务进度。解析后的页面、打开的 socket、目录列表留在内存。

不要把应用状态写进自己的文件，也不要直接调 `history` node 做存储；`Unit` 是 SDK 的持久化契约，让同一份 node 代码在 SDK 运行的任何地方都工作。

## 8. 运行它

运行时属于 SDK，不属于包。一条命令启动一个包——或者多个包，每个有自己的连接：

```console
$ node-agent-sdk .                        # 这个包，使用 NODE_AGENT_BUS_URL / NODE_AGENT_TOKEN
$ npx node-agent-sdk ../hello              # 任意包目录
$ NODE_AGENT_BUS_URL=ws://127.0.0.1:8788 NODE_AGENT_TOKEN=demo-token node-agent-sdk ../hello
```

环境变量和命令行表达同样的东西：`NODE_AGENT_BUS_URL`、`NODE_AGENT_TOKEN`、`NODE_AGENT_TENANT`、`NODE_AGENT_TRANSPORT`（默认 `websocket`；`legacy` 只给 Python 总线和老部署）以及 host 调用上限 `NODE_AGENT_CALL_DEADLINE_MS`。runner 加载 `package.json`、校验 manifest、启动 `NodeHost`，并保持能力注册到 `SIGINT` / `SIGTERM`。

`servePackage(directory, options)` 是同一个运行时的函数形式。node 加入后返回 `NodeHost`；调用 `host.stop()` 注销。`options` 可覆盖 `url`、`token`、`tenantId`、`transport`，也可设置 `id`（用另一个总线名注册同一个包，`name` 和 `packageId` 一起改）和 `label`（目录里的本地化显示名）。

```ts
import { fileURLToPath } from 'node:url';
import { servePackage, servePackages } from '@node-agent/sdk';

const one = await servePackage(fileURLToPath(new URL('..', import.meta.url)), { id: 'hello-local' });
console.log(`${one.manifest.name}: joined`);
await one.stop();
```

`servePackages([...])` 是多包形式；一个加入失败会停止全部 host。

## 9. 测试它

用 SDK host 的测试能抓住错误地址、缺失 manifest schema 和调用者会遇到的拒绝。`NodeHost` 让这件事很便宜：给它包的 manifest 和类，用假 `BusSession`（快、无网络）或测试需要总线时用真实 `WebSocketBusSession` 驱动。

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NodeHost, nodeManifestOfPackage, type BusSession } from '@node-agent/sdk';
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
  } finally {
    await host.stop();
  }
});
```

真实总线把 `memoryBus()` 换成 `new WebSocketBusSession()`，在测试总线监听后启动 host；调用者可以 `connect`、`register` 自己的 manifest 再 `call`。`nodeManifestOfPackage` 读取并校验真实 `package.json`，所以用它也检查了总线会看到的 manifest。

- `node --test test/*.test.ts` 在 Node 23.6+ 上跑 TypeScript 测试（type stripping，不用构建）；仓库包用 `node --import ./test/ts-resolve.mjs --test test/*.test.ts` 把 workspace 包解析到源码。测试放在包 `test/`，但 `nodes` 项目不能有 `test/`，因为那是第三层路径，项目只允许 `src` 一个子目录。
- 保留 manifest 断言：`node.caps` 名与类导出的 handler 完全一致，每个 cap schema 有 `type`，`node.i18n` / labels 覆盖英文和中文。
- DivKit 页面通过 host 调 `ui`，断言 `format === 'divkit'`、卡片有预期的变量和 action payload、`language: 'zh-CN'` 改变可见文字，并断言回答不是 HTML 字符串。
- 同时测成功和拒绝，确认 `dispose()` 执行；node 用 `ctx.bind` 时，测同一租户两次和另一个租户一次，证明对象共享且被 `ctx.unbind` 清掉。

## 10. 检查清单

- [ ] `package.json` 有 `type: "module"`、`publisher`、semver `version`，以及带 `id`、`desc`、`entry`、`caps`（每个都是 JSON Schema）、`icon` 的 `node` 块；可选 `bindings` 和 `i18n` 合法；`entry` default export `Node` 类；如果有 `bin`，包含 `entry`。
- [ ] 类继承 `Node`、接收 `ctx`，每个 handler 校验参数、回答文本或结构化数据、用一行错误拒绝。
- [ ] host 按名字拒绝未知能力，而不是回答 `undefined`。
- [ ] 没有请求级状态放在模块级变量；`dispose()` 清理每次调用的资源；租户级对象用 `ctx.bind` 和声明的 `node.bindings`。
- [ ] `ui` 返回 `{format: 'divkit', json: ...}`，包含 card、variables 和 `node-agent://custom` 的 action；字面量 `@{` 和反斜杠已转义；新 node 不返回 HTML，除非明确使用 HTML/React 页面。
- [ ] 页面文字用 `pageLanguage` + `resourceTexts`（或 `Text`），`en.json` 和 `zh-CN.json` 覆盖每个 cap 和参数，action payload 保留访问的 `uiArgs`。
- [ ] 持久状态只用 `ctx.unit(...)`；存储由 SDK 选择，不直接做 history/文件存储决策，也没有只存在内存里的持久数据。
- [ ] 包只依赖 `@node-agent/sdk`，不 import 兄弟 node 包；测试用 `NodeHost` 跑成功和拒绝，`npm run build` 通过。
