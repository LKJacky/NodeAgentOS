// The HTTP side of api_server: an OpenAI-style chat-completions endpoint in front of the agent
// node. The listener is deliberately small: token in, one message out, and the bus call is the
// only thing that talks to the agent.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export type ApiCall = (
  node: string,
  cap: string,
  args: Record<string, unknown>,
  tenantId: string,
) => Promise<unknown>;

export type ApiServerOptions = {
  /** The bus credential; the bearer token names its tenant and is verified with this. */
  readonly busToken: string;
  readonly call: ApiCall;
  /** A tenant's saved choice; absent means every verified token is accepted. */
  readonly enabledFor?: (tenantId: string) => boolean | Promise<boolean>;
  readonly host?: string;
  readonly port?: number;
  readonly agentNode?: string;
  readonly maxBodyBytes?: number;
};

export type ApiServerHandle = {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  stop(): Promise<void>;
};

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_AGENT_NODE = 'agent';
const API_TOKEN_PREFIX = 'api-server:';

/** The API token is minted from the bus credential, never configured separately.
 *
 * This mirrors the private-node join key: the tenant is public, the signature is
 * HMAC(busToken, purpose + tenant). A token for one tenant is useless for another,
 * and rotating NODE_AGENT_TOKEN rotates every API token with it.
 */
export function apiTokenFor(busToken: string, tenantId: string): string {
  const signature = createHmac('sha256', busToken)
    .update(`${API_TOKEN_PREFIX}${tenantId}`)
    .digest('base64url');
  return `${tenantId}.${signature}`;
}

/** Verify a presented token and return the tenant it names, or null. */
export function tenantFromApiToken(busToken: string, presented: string): string | null {
  const split = presented.lastIndexOf('.');
  if (split < 1) return null;
  const tenantId = presented.slice(0, split);
  const expected = Buffer.from(apiTokenFor(busToken, tenantId));
  const received = Buffer.from(presented);
  return expected.length === received.length && timingSafeEqual(expected, received)
    ? tenantId
    : null;
}

function json(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function fail(
  res: ServerResponse,
  status: number,
  message: string,
  type = 'invalid_request_error',
): void {
  json(res, status, { error: { message, type } });
}

function presentedToken(req: IncomingMessage): string {
  const header = req.headers.authorization ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim() ?? '';
  const key = Array.isArray(req.headers['x-api-key'])
    ? req.headers['x-api-key'][0]
    : req.headers['x-api-key'];
  return bearer || (typeof key === 'string' ? key.trim() : '');
}

async function readBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) throw new Error(`request body is larger than ${limit} bytes`);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('request body is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => {
      if (typeof part === 'string') return part;
      if (typeof part === 'object' && part !== null) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') return text;
      }
      return '';
    })
    .join('');
}

function messageOf(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.msg === 'object' && body.msg !== null && !Array.isArray(body.msg)) {
    return body.msg as Record<string, unknown>;
  }
  if (typeof body.message === 'string') return { role: 'user', content: body.message };
  if (typeof body.prompt === 'string') return { role: 'user', content: body.prompt };
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last = messages.at(-1);
  if (typeof last === 'string') return { role: 'user', content: last };
  if (typeof last === 'object' && last !== null && !Array.isArray(last)) {
    const line = { ...(last as Record<string, unknown>) };
    if (typeof line.role !== 'string' || line.role === '') line.role = 'user';
    line.content = contentText(line.content);
    return line;
  }
  throw new Error('a message is required: send messages, message, prompt or msg');
}

function priorityOf(body: Record<string, unknown>): 'queue' | 'interpret' | undefined {
  if (body.priority === undefined) return undefined;
  if (body.priority !== 'queue' && body.priority !== 'interpret') {
    throw new Error('priority must be "queue" or "interpret"');
  }
  return body.priority;
}

function modelAndAgent(
  body: Record<string, unknown>,
  defaultAgentNode: string,
): { node: string; agent?: string } {
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const explicit = typeof body.agent === 'string' ? body.agent.trim() : '';
  const name = explicit || model;
  if (name === '') return { node: defaultAgentNode };
  // Keep the old `agent:helper` spelling working, but `model` itself now names an agent.
  const at = name.indexOf(':');
  if (at === defaultAgentNode.length && name.slice(0, at) === defaultAgentNode) {
    const agent = name.slice(at + 1);
    return agent === '' ? { node: defaultAgentNode } : { node: defaultAgentNode, agent };
  }
  return name === defaultAgentNode
    ? { node: defaultAgentNode }
    : { node: defaultAgentNode, agent: name };
}

/** All agents this stack runs, with the main agent first. */
async function agentModels(call: ApiCall, node: string, tenantId: string): Promise<string[]> {
  try {
    const value = await call(node, 'agents', {}, tenantId);
    const rows = (value as { agents?: unknown })?.agents;
    if (!Array.isArray(rows)) return [node];
    const names = rows
      .map((row) =>
        typeof row === 'object' && row !== null ? (row as { name?: unknown }).name : undefined,
      )
      .filter((name): name is string => typeof name === 'string' && name !== '');
    return names.length === 0 ? [node] : names;
  } catch {
    return [node];
  }
}

function assistantText(value: unknown): string {
  if (!Array.isArray(value)) return typeof value === 'string' ? value : '';
  const assistant = [...value]
    .reverse()
    .find(
      (line): line is Record<string, unknown> =>
        typeof line === 'object' &&
        line !== null &&
        !Array.isArray(line) &&
        (line as { role?: unknown }).role === 'assistant',
    );
  return assistant === undefined ? '' : contentText(assistant.content);
}

function completion(
  id: string,
  model: string,
  content: string,
  agent: string | undefined,
  raw: unknown,
): Record<string, unknown> {
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    ...(agent === undefined ? {} : { agent }),
    node_agent: { messages: raw },
  };
}

function noWaitResponse(
  id: string,
  model: string,
  status: string,
  agent: string | undefined,
): Record<string, unknown> {
  return {
    id,
    object: 'chat.completion.queued',
    created: Math.floor(Date.now() / 1000),
    model,
    status,
    ...(agent === undefined ? {} : { agent }),
  };
}

export async function startApiServer(options: ApiServerOptions): Promise<ApiServerHandle> {
  if (options.busToken.trim() === '') {
    throw new Error('the bus token must not be empty');
  }
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8791;
  const limit = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const defaultAgentNode = options.agentNode ?? DEFAULT_AGENT_NODE;

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (req.method === 'GET' && url.pathname === '/health') {
        json(res, 200, { ok: true });
        return;
      }
      const tenant = tenantFromApiToken(options.busToken, presentedToken(req));
      if (tenant === null) {
        fail(res, 401, 'missing or invalid bearer token', 'authentication_error');
        return;
      }
      if (options.enabledFor !== undefined && !(await options.enabledFor(tenant))) {
        fail(res, 403, 'this user has turned the API off', 'permission_error');
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        const models = await agentModels(options.call, defaultAgentNode, tenant);
        json(res, 200, {
          object: 'list',
          data: models.map((id) => ({ id, object: 'model', owned_by: 'node-agent' })),
        });
        return;
      }
      const blocking = url.pathname === '/v1/chat' || url.pathname === '/v1/chat/completions';
      const noWait = url.pathname === '/v1/chat_no_wait';
      if (!blocking && !noWait) {
        fail(res, 404, `unknown path ${url.pathname}`, 'not_found_error');
        return;
      }
      if (req.method !== 'POST') {
        fail(res, 405, 'use POST for this endpoint', 'method_not_allowed');
        return;
      }

      let body: Record<string, unknown>;
      try {
        body = await readBody(req, limit);
      } catch (error) {
        fail(res, 400, error instanceof Error ? error.message : String(error));
        return;
      }
      if (body.stream === true) {
        fail(res, 400, 'streaming is not supported; use the blocking endpoint or chat_no_wait');
        return;
      }

      let message: Record<string, unknown>;
      let priority: 'queue' | 'interpret' | undefined;
      let target: { node: string; agent?: string };
      try {
        message = messageOf(body);
        priority = priorityOf(body);
        target = modelAndAgent(body, defaultAgentNode);
      } catch (error) {
        fail(res, 400, error instanceof Error ? error.message : String(error));
        return;
      }

      const wait = !noWait && body.wait !== false && body.no_wait !== true && body.async !== true;
      const id = `chatcmpl-${randomUUID()}`;
      const args: Record<string, unknown> = { msg: message };
      if (priority !== undefined) args.priority = priority;
      if (target.agent !== undefined) args.agent = target.agent;
      try {
        const value = await options.call(target.node, wait ? 'chat' : 'chat_no_wait', args, tenant);
        const modelName = target.agent ?? target.node;
        if (wait) {
          json(res, 200, completion(id, modelName, assistantText(value), target.agent, value));
        } else {
          json(res, 202, noWaitResponse(id, modelName, String(value), target.agent));
        }
      } catch (error) {
        fail(res, 502, error instanceof Error ? error.message : String(error), 'upstream_error');
      }
    })().catch((error) => {
      if (!res.headersSent) {
        fail(res, 500, error instanceof Error ? error.message : String(error), 'internal_error');
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actual = typeof address === 'object' && address !== null ? address.port : port;
  return {
    host,
    port: actual,
    url: `http://${host}:${actual}`,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
