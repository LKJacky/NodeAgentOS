# api_server

Token-authenticated HTTP chat API in front of an agent node.

## Start

```bash
NODE_AGENT_TOKEN=change-me \
node node_agent/node-agent/dist/serve.js
```

The bearer token is **derived** from `NODE_AGENT_TOKEN` and the calling tenant, in the same
spirit as the private-node join key. It is not configured separately. The process is
user-independent: the UI asks `status` in the caller's bus tenant, and that tenant's token is
computed for the page. One HTTP listener is shared by all tenants and always runs. Each user's
`ApiServerNode` keeps a per-tenant `Unit` in `ctx.bind` for the page's switch: it stores whether
that user wants to use the shared API, and never stops the listener for other users.

Environment:

- `NODE_AGENT_TOKEN` — bus credential; the bearer token names its tenant and is verified with it.
- `NODE_AGENT_API_BIND` / `NODE_AGENT_API_PORT` — internal listener; node-agent binds it to loopback on a free port and routes `/v1/*` plus `/health` through the built-in door. Set them only when running this node standalone.
- `NODE_AGENT_API_AGENT` — agent node name, default `agent`.
- `NODE_AGENT_API_DEADLINE_MS` — bus call deadline, default ten minutes.
- `NODE_AGENT_API_URL` — public base URL shown on the page; node-agent sets it to the door origin.

## Curl

Blocking, OpenAI-style:

```bash
curl -s http://127.0.0.1:8080/v1/chat/completions \
  -H 'Authorization: Bearer <derived-api-token>' \
  -H 'Content-Type: application/json' \
  -d '{"model":"agent","messages":[{"role":"user","content":"hello"}]}'
```

No wait:

```bash
curl -s http://127.0.0.1:8080/v1/chat_no_wait \
  -H 'Authorization: Bearer <derived-api-token>' \
  -H 'Content-Type: application/json' \
  -d '{"message":"run this in the background"}'
```

`POST /v1/chat` is an alias of the blocking endpoint. `POST /v1/chat/completions` also accepts
`"wait": false`, `"no_wait": true` or `"async": true` to select `chat_no_wait`.

`model` names an agent, not a provider model: `agent` is the main agent, `helper` is a sub-agent.
`GET /v1/models` lists every agent this stack runs. The `agent` field accepts the same name; the old
`agent:helper` spelling is still accepted.

```json
{ "model": "helper", "messages": [{ "role": "user", "content": "report" }] }
```

`GET /v1/models` and `GET /health` are available; `/health` needs no token, every other route does.

## UI and switch

The node has a page in the web UI: open the **API server** tab from the launcher. It shows the
bound endpoint, the token rule, copyable `curl` and OpenAI Python examples, and the full route
list. The switch on that page starts or stops the HTTP listener without stopping the node or the
rest of the stack; the page stays reachable while the listener is off. The switch is also available
as the `set-enabled` capability. The page also shows a copyable `env NODE_AGENT_BUS_URL=...
NODE_AGENT_TOKEN=... npx @node-agent/shell` command using the deployment user's private join token.
