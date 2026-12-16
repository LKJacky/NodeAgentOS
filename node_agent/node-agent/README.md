# @node-agent/local

Run NodeAgentOS locally: one persistent agent, one bus, and the core nodes in a single command.

## Install

```bash
npx @node-agent/local
# open http://127.0.0.1:8790/
```

Node 23.6 or newer is required. Bring an OpenAI-compatible model key; the first run opens the
onboarding page and stores the setup locally.

## Environment

| variable | meaning |
|---|---|
| `NODE_AGENT_BUS_PORT` | bus port; `0` picks a free one |
| `NODE_AGENT_BUS_BIND` | bus bind address, default `127.0.0.1` |
| `NODE_AGENT_NODES` | extra core nodes, comma separated package names |
| `NODE_AGENT_ACCESS_TOKEN` | optional login proxy token; unset keeps the stack local |
| `NODE_AGENT_USER` | deployment user id, default `default` |
| `NODE_AGENT_RUNTIME_PORT` | externally reachable HTTP runtime API port; unset uses an internal ephemeral port |
| `NODE_AGENT_RUNTIME_BIND` | runtime API bind address, default `127.0.0.1` |
| `NODE_AGENT_RUNTIME_SERVICE_TOKEN` | bearer token the runtime API requires when its port is set |

```bash
node-agent --runtime-port 8793 --runtime-token '<service-token>'
# runtime: http://127.0.0.1:8793
```

The same three settings can come from the `NODE_AGENT_RUNTIME_*` variables above. The API token is
separate from the bus token on purpose: the runtime API can start and stop nodes.

## Several users on one door

Pass `--multi-user` to turn this on. Without it the door serves the one `NODE_AGENT_USER`
identity and `/user` is not routed.

`/user` lists the runtime's users, and `/user/<id>` opens that user's webui root:

```text
http://127.0.0.1:8790/user
http://127.0.0.1:8790/user/alice/
http://127.0.0.1:8790/user/bob/
```

The root request is served as the webui root, and the door signs `alice` or `bob` as the tenant.
The visit also sets an HttpOnly `node_agent_user` cookie, so the page's absolute asset and API paths
(`/webui/...`, `/call`, `/events`) keep that user after the entry URL. A bare `/user/alice` opens
the same root. Only `/user/<id>` and `/user/<id>/` are accepted; deeper paths such as
`/user/alice/panel/agent` are not a supported form. The cookie is one active user per browser
origin; use `/user/alice/` or `/user/bob/` to switch.

## What starts

- the runtime and shared WebSocket bus
- the persistent agent and history
- the optional core nodes: provider, webui, notes, files, todo, timer, search, introduce, nodes
- an HTTP runtime API, used by the entry through `RuntimeClient`; `--runtime-port` only exposes it externally

The runtime, the bus and the core nodes are bundled into the launcher, so none of them needs a
separate registry install. Only `@node-agent/sdk` and third-party model/search libraries are ordinary
dependencies. See the repository README for the architecture and Node contract.

## License

MIT
