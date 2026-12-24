# @node-agent/provider

A node that owns the stack's LLM credentials and serves chat to whoever asks. It keeps no
conversation: a caller sends the whole transcript, gets an answer, and the provider remembers nothing
between requests.

The TypeScript implementation lives in src/ and the Python twin remains in python/; the Python implementation is independent. npm install && npm run build builds the TS node, and
npm start runs it against the bus.

Capabilities:

- `provider.providers({})` — the named rows, never the keys
- `provider.save_provider({ name, config })` and `provider.delete_provider({ name })` — private page operations
- `provider.row({ name })` — one row exactly as it is stored, key included, for a caller that dials the
  model in its own process (declared for `agent` alone; the rows are filed in history under this
  node's name, so this is the one way to them)
- `provider.chat({ name, messages, tools?, max_completion_tokens? })` — one finished answer
- `provider.start_stream({ name, messages, tools?, max_completion_tokens? })` → `{ stream_id, topic }` —
  an id for one stream; the model is not dialled yet
- `provider.stream_ready({ stream_id })` — the caller is subscribed to `provider.stream.<stream_id>`;
  the answer now arrives there as `chunk` events and a closing `done` (an `error` event if it fails)
- `provider.cancel_stream({ stream_id })` — stop a stream by the id it was given, started or not,
  and the page (`ui`) that makes the rows

A stream is three calls because an event is only delivered to a node that was already subscribed when
it was published: the id comes back first, the caller subscribes to it, and only then does
`stream_ready` let the model speak. No first delta can be published into an empty room, and the id
is forgotten when the stream ends, fails, is cancelled, or waits more than a minute for a ready.

The node is the address, not the model call: `@node-agent/provider/core` exports the same rows, the
same `buildProvider` wires, `providerRequest` / `runChat` and the row stores, so a caller that holds a
row can dial it in its own process with exactly this package's behaviour and failure sentences. The
node itself is built on that module, so there is one implementation of a model request, not two.

## AI SDK only (TypeScript)

The TypeScript runtime uses a single `AiSdkProvider` for remote and in-process calls.
Legacy `type` values migrate on read: `openai` → `openai-compatible` (default OpenAI v1),
`anthropic` / `claude` → `anthropic` (append `/v1` if missing), `deepseek` → `deepseek`,
`responses` → `responses`. The persisted shape on save is `{type: "ai-sdk", upstream, ...}`.
Send full transcripts, including tool results: every wire is used the same way, statelessly. The
provider keeps no conversation handle, so Responses and Chat Completions both resend the whole
transcript and rely on the automatic prefix cache; tools are sorted by name so that prefix is
byte-stable across rounds. OpenAI Responses (`responses` and `azure`) requests carry a
`prompt_cache_key` hashed from the provider row, so every request through that row is routed to the
same cache shard. Responses requests send `store: false` with
`include: ["reasoning.encrypted_content"]`, so a replayed reasoning item travels inline as encrypted
content instead of an `item_reference` into a server store, and it stays inside the cached prefix.
`prompt_cache_retention` is not sent (the upstream default applies). Chat Completions replays a
reasoning model's `reasoning_content` the same way. `provider_state` keeps only the provider-private
part options (encrypted reasoning, thinking signatures, item ids); the text, reasoning and
tool-call payloads are rebuilt from the public message, and a legacy full-message state is still
read. Public fields from another wire (or a rebuilt history) are never forwarded. When either wire
reports cached tokens, `usage.cached_tokens` carries them.
Old private state is not replayed. Use `extra_body` only on Chat Completions (`openai`,
`openai-compatible`, `deepseek`). Legacy `organization` is retained, but its header is sent only to the official HTTPS OpenAI origin, not proxies. The SDK controls reasoning presets and token field names.

Select an **Upstream protocol**. New rows in the UI default to `auto`.
For example, to use an Ollama server reachable from the process making the model call:

```json
{"type":"ai-sdk","upstream":"auto","base_url":"http://localhost:11434/v1","model_name":"qwen3:8b"}
```

- `auto` with a blank Base URL uses Vercel AI Gateway. Otherwise it matches official hosts and paths like
  `/anthropic/v1`, `/v1beta` and `/v4/ai`. Loopback `/v1` uses Chat Completions. Unknown URLs require manual selection.
  It never probes other servers, guesses from the model ID, or retries using another protocol.
- `openai-compatible` requires an API prefix (often ending in `/v1`). A key is optional for this
  protocol, including when selected by `auto`. Use it for local models or third-party proxies.
- `openai` (Chat Completions), `responses` (OpenAI Responses), `anthropic`, `google` (Gemini),
  and `deepseek` connect directly. Use the vendor's key and model ID. Leave `base_url` empty for
  the official endpoint or supply a proxy API prefix. Select `responses` explicitly, since its
  API prefix is shared with Chat Completions.
- `gateway` uses Vercel AI Gateway and a Gateway key plus a model ID like `openai/gpt-4o`.
  Legacy rows without `upstream` or `ai_provider` still use Gateway, including custom prefixes.

Changing the endpoint requires re-entering the key. Tool execution remains in the agent.

The selector is generated from the same `routes` table as the backend. Each SDK package is
loaded only when selected. Names below are the `upstream` values, not model IDs.

| Family | Upstream values | Notes |
| --- | --- | --- |
| OpenAI | `openai`, `responses`, `openai-completion` | Chat, Responses, legacy Completions |
| Custom endpoints | `openai-compatible`, `compatible-completion`, `open-responses` | Base URL required; anonymous allowed. Open Responses also accepts the full `/responses` URL. |
| Anthropic / AWS | `anthropic`, `amazon-bedrock`, `anthropic-aws` | Bedrock uses a bearer API key (default us-east-1); Claude on AWS uses an API key and `workspace_id` (default us-west-2). Set a regional prefix to change regions. |
| Azure | `azure`, `azure-chat`, `azure-completion`, `azure-deepseek` | Supply `https://RESOURCE.openai.azure.com/openai/v1` and the deployment name. `azure` is Responses. |
| Google | `google`, `google-interactions`, `google-vertex` | Gemini, Interactions, Vertex Express API key |
| Vertex OAuth | `vertex-gemini`, `vertex-interactions`, `vertex-anthropic`, `vertex-maas`, `vertex-xai` | Supply a project-specific API prefix and an OAuth access token as the key; no token refresh or host credentials. Use the publisher prefix for Gemini, `/publishers/anthropic/models` for Claude, `/endpoints/openapi` for MaaS/xAI. |
| DeepSeek / Mistral | `deepseek`, `deepseek-responses`, `mistral`, `mistral-conversation` | Select the API explicitly when sharing a URL. |
| Chat and legacy text | `deepinfra`, `fireworks`, `togetherai` | Append `-completion` for legacy text Completions. |
| Other direct routes | `alibaba`, `baseten`, `cerebras`, `cohere`, `gmicloud`, `groq`, `huggingface`, `meta`, `minimax`, `moonshotai`, `perplexity`, `subquadratic`, `tencent`, `xai`, `zai` | Meta uses Open Responses; Perplexity uses Agent. |

This covers language generation, not every community plugin or non-language SDK operation.
Features vary by endpoint. Traditional text Completions are not tool-calling chat models. For
Gemini, Bedrock and text Completions, initial system instructions are joined and later system
notices are sent as labeled user messages in place because these wires reject mid-turn system roles.

### Test connection

The page previews the route via `connection` (no upstream request). Test uses the current
form's endpoint, credentials and model without saving. A saved key is reused only for the same
row and endpoint. The test uses a fixed prompt, not history, tools or custom body fields.
Explicit/recognized routes get one request. For unknown prefixes, confirmation permits up to
four potentially billed requests: Chat Completions, Messages, Gemini and Open Responses.
Only HTTP 404/405 advances to another protocol. Redirects are not followed. A successful
probe selects the protocol in the form; click Save to persist it.
